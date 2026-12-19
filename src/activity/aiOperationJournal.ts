import { AiNoteError, pathCompareKey } from "./aiEditProtocol";

interface AiOperationRequest {
	operationId: string;
	path: string;
	fingerprint: string;
	beforeSha256: string;
}

interface Receipt {
	request: AiOperationRequest;
	state: "committed" | "not_committed" | "reviewed";
	result?: unknown;
}

function journal(root: string) {
	const fs = require("fs") as typeof import("fs");
	const path = require("path") as typeof import("path");
	const crypto = require("crypto") as typeof import("crypto");
	const dir = path.join(root, "ai-operation-journal");
	fs.mkdirSync(dir, { recursive: true, mode: 0o700 });
	const hash = (key: string) => crypto.createHash("sha256").update(key).digest("hex");
	return { fs, dir, crypto, path,
		pending: (note: string) => path.join(dir, hash(pathCompareKey(note)) + ".pending"),
		entry: (id: string) => path.join(dir, hash(id) + ".request"),
		done: (id: string) => path.join(dir, hash(id) + ".json"),
	};
}

type Journal = ReturnType<typeof journal>;

function read<T>(j: Journal, file: string): T | undefined {
	try { return JSON.parse(j.fs.readFileSync(file, "utf8")); }
	catch (error) {
		if ((error as NodeJS.ErrnoException).code === "ENOENT") return undefined;
		throw new AiNoteError("IO_ERROR", "操作记录损坏，暂停写入以免重复提交", { retrySafe: false });
	}
}

function prune(j: Journal) {
	const files = j.fs.readdirSync(j.dir).filter(name => name.endsWith(".json"));
	if (files.length <= 500) return;
	const entries = files.map(name => j.path.join(j.dir, name)).map(file => ({ file, time: j.fs.statSync(file).mtimeMs }));
	for (const { file } of entries.sort((a, b) => a.time - b.time).slice(0, files.length - 500)) {
		j.fs.unlinkSync(file);
	}
}

// 只有第一个成功发布终态的执行者可以释放路径，迟到的响应不能删除下一笔操作的保护。
export function settleAiOperation(root: string, id: string, state: Receipt["state"], result?: unknown) {
	const j = journal(root);
	const request = read<AiOperationRequest>(j, j.entry(id));
	if (!request) {
		if (read<Receipt>(j, j.done(id))) return;
		throw new Error("未找到待核验的操作编号");
	}
	const temp = j.path.join(j.dir, j.crypto.randomUUID() + ".tmp");
	try {
		j.fs.writeFileSync(temp, JSON.stringify({ request, state, result }), { flag: "wx", mode: 0o600 });
		try { j.fs.linkSync(temp, j.done(id)); }
		catch (error) {
			if ((error as NodeJS.ErrnoException).code === "EEXIST") return;
			throw error;
		}
		const pending = j.pending(request.path);
		if (read<AiOperationRequest>(j, pending)?.operationId === id) j.fs.unlinkSync(pending);
		j.fs.unlinkSync(j.entry(id));
		try { prune(j); } catch { /* 清理失败不会改变已确认的提交结果 */ }
	} finally {
		j.fs.rmSync(temp, { force: true });
	}
}

function reserve(j: Journal, request: AiOperationRequest) {
	const id = request.operationId;
	if (!/^[A-Za-z0-9_-]{1,128}$/.test(id)) throw new AiNoteError("INVALID_REQUEST", "操作编号格式无效");
	const receipt = read<Receipt>(j, j.done(id));
	if (receipt) {
		if (JSON.stringify(receipt.request) !== JSON.stringify(request) || receipt.state !== "committed") {
			throw new AiNoteError("OPERATION_CONFLICT", "操作编号已使用，请核验后使用新编号", { retrySafe: false });
		}
		return receipt;
	}
	const options = { flag: "wx", mode: 0o600 };
	try {
		j.fs.writeFileSync(j.entry(id), JSON.stringify(request), options);
		try {
			if (j.fs.existsSync(j.done(id))) throw new AiNoteError("OPERATION_CONFLICT", "操作编号已完成");
			j.fs.writeFileSync(j.pending(request.path), JSON.stringify({ ...request, pid: process.pid }), options);
		} catch (error) {
			j.fs.unlinkSync(j.entry(id));
			throw error;
		}
	} catch (error) {
		if ((error as NodeJS.ErrnoException).code !== "EEXIST") throw error;
		const pending = read<AiOperationRequest>(j, j.pending(request.path));
		throw new AiNoteError("OPERATION_PENDING", "上次操作正在执行或结果未知，禁止重复提交，请回读核验", {
			commitState: "unknown", details: { pendingOperationId: pending?.operationId ?? id },
		});
	}
}

export async function runAiOperation<T>(root: string, request: AiOperationRequest, run: () => Promise<T>): Promise<T> {
	const receipt = reserve(journal(root), request);
	if (receipt) return receipt.result as T;
	let result: T;
	try { result = await run(); }
	catch (error) {
		if (error instanceof AiNoteError && error.commitState === "not_committed") {
			settleAiOperation(root, request.operationId, "not_committed");
		}
		throw error;
	}
	try { settleAiOperation(root, request.operationId, "committed", result); }
	catch {
		if (result && typeof result === "object") {
			return { ...result, journalWarning: "正文操作已完成，但未能保存操作回执，禁止重放" };
		}
	}
	return result;
}

// 离线时仅当旧写入进程已退出才解除隔离；在线桥接传入 activeOperationIds 时，仅当桥接侧已无该在途操作才结算为 reviewed。
// 任何情况下都不能据此推断旧请求成功或失败。
export function reviewInterrupted(root: string, path: string, currentSha256: string, activeOperationIds?: ReadonlySet<string>) {
	const j = journal(root);
	const pending = read<AiOperationRequest & { pid: number }>(j, j.pending(path));
	if (!pending) return undefined;
	if (activeOperationIds !== undefined) {
		if (!activeOperationIds.has(pending.operationId)) {
			settleAiOperation(root, pending.operationId, "reviewed", { currentSha256 });
			return "上次写入结果未确认且桥接侧已无在途操作，已记录当前版本。请逐项核对正文，禁止直接重放旧操作。";
		}
		return "上次写入仍在桥接侧执行，暂停修改。请等待回执后再重新读取全文。";
	}
	if (Number.isSafeInteger(pending.pid) && pending.pid > 0) {
		try { process.kill(pending.pid, 0); }
		catch (error) {
			if ((error as NodeJS.ErrnoException).code === "ESRCH") {
				settleAiOperation(root, pending.operationId, "reviewed", { currentSha256 });
				return "上次写入进程已退出，已记录当前版本。请逐项核对正文，禁止直接重放旧操作。";
			}
		}
	}
	return "上次写入尚未确认，暂停修改。请等待回执，必要时退出原写入进程和 Obsidian 后重新读取全文。";
}
