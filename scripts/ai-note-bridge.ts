import { readFileSync } from "node:fs";
import { join } from "node:path";
import { request } from "node:http";
import { AI_BRIDGE_PROTOCOL_VERSION, AiBridgeInfo, AiNoteError, AiNoteErrorCode, parseAiBridgeInfo, pathCompareKey } from "../src/activity/aiEditProtocol";
import { hostClosed } from "./ai-note-host";

type Data = Record<string, unknown>;
const endpoints = new Map([
	["read_note", "/read"], ["write_note", "/write"], ["patch_note", "/patch"],
	["list_note_backups", "/backups/list"], ["restore_note_backup", "/backups/restore"],
]);

function invalid(message: string): never {
	throw new AiNoteError("BRIDGE_INVALID", message, { retrySafe: false });
}

function discover(root: string, vault: string): AiBridgeInfo | undefined {
	let info: AiBridgeInfo | undefined;
	try {
		info = parseAiBridgeInfo(JSON.parse(readFileSync(join(root, "bridge.json"), "utf8")));
	} catch (error) {
		if ((error as NodeJS.ErrnoException).code === "ENOENT") return undefined;
		return invalid("无法读取本机桥接信息，已暂停写入");
	}
	if (!info) return invalid("桥接信息损坏");
	if (pathCompareKey(info.vaultRoot) !== pathCompareKey(vault)) return invalid("桥接笔记库不匹配，已拒绝访问");
	if (info.protocolVersion !== AI_BRIDGE_PROTOCOL_VERSION) return invalid("桥接协议不匹配，请同步更新插件和写入脚本");
	try { process.kill(info.pid, 0); }
	catch (error) {
		if ((error as NodeJS.ErrnoException).code === "ESRCH") return undefined;
		return invalid("无法确认桥接宿主身份");
	}
	return info;
}

export async function assertOffline(root: string, vault: string): Promise<void> {
	if (!await hostClosed() || discover(root, vault)) {
		throw new AiNoteError("BRIDGE_UNAVAILABLE", "无法确认 Obsidian 已退出，禁止绕过编辑器保护写入磁盘", { retrySafe: false });
	}
}

function transportError(code: AiNoteErrorCode, message: string, write: boolean, details: Data) {
	return new AiNoteError(code, message + (write ? "。写入结果未知，请先重读核对，禁止重复提交" : ""), {
		commitState: write ? "unknown" : "not_committed", retrySafe: false, details,
	});
}

function decodeResponse(body: string, endpoint: string, payload: Data): Data {
	const result = JSON.parse(body);
	if (result?.ok === false && typeof result.errorCode === "string" && typeof result.message === "string" &&
		["not_committed", "unknown", "committed"].includes(result.commitState)) {
		throw new AiNoteError(result.errorCode, result.message, {
			commitState: result.commitState, retrySafe: result.retrySafe === true, details: result.details,
		});
	}
	if (result?.ok !== true || result.channel !== "obsidian-bridge") throw new Error();
	if (endpoint === "/read") {
		if (typeof result.content !== "string" || !/^[a-f0-9]{64}$/.test(result.beforeSha256)) throw new Error();
	} else if (endpoint === "/backups/list") {
		if (!Array.isArray(result.backups)) throw new Error();
	} else if (result.beforeSha256 !== payload.beforeSha256 || result.operationId !== payload.operationId ||
		!["committed", "unchanged"].includes(result.noteStatus) || !/^[a-f0-9]{64}$/.test(result.afterSha256)) throw new Error();
	return result;
}

const READ_TIMEOUT_MS = 4000;
const WRITE_TIMEOUT_MS = 15000;

function callBridge(port: number, token: string, endpoint: string, payload: Data, write: boolean): Promise<Data> {
	const body = Buffer.from(JSON.stringify(payload));
	const start = Date.now();
	let connectedAt: number | undefined;
	return new Promise((resolve, reject) => {
		const req = request({ hostname: "127.0.0.1", port, path: endpoint, method: "POST", agent: false,
			headers: { Authorization: "Bearer " + token, "Content-Type": "application/json", "Content-Length": body.length } });
		const details = () => ({ endpoint, durationMs: Date.now() - start, connected: !!connectedAt,
			connectMs: connectedAt && connectedAt - start, sent: req.writableFinished });
		const fail = (code: AiNoteErrorCode, reason: string, uncertain = write, extra: Data = {}) => {
			clearTimeout(timer);
			reject(transportError(code, reason, uncertain, { ...details(), ...extra }));
			req.destroy();
		};
		const timer = setTimeout(() => fail("BRIDGE_TIMEOUT", "本地桥接超时"), write ? WRITE_TIMEOUT_MS : READ_TIMEOUT_MS);
		req.on("socket", socket => socket.once("connect", () => { connectedAt = Date.now(); }));
		req.on("error", error => {
			const code = (error as NodeJS.ErrnoException).code;
			const refused = !connectedAt && code === "ECONNREFUSED";
			fail(refused ? "BRIDGE_UNAVAILABLE" : "BRIDGE_DISCONNECTED", "本地桥接连接失败", write && !refused, { code });
		});
		req.on("response", res => {
			const status = res.statusCode ?? 0;
			res.on("error", () => fail("BRIDGE_DISCONNECTED", "桥接响应中断"));
			if (status !== 200) return fail("BRIDGE_HTTP_ERROR", "桥接返回 HTTP " + status, write && ![401, 403].includes(status), { status });
			const chunks: Buffer[] = [];
			res.on("data", chunk => chunks.push(chunk));
			res.on("end", () => {
				clearTimeout(timer);
				try { resolve({ ...decodeResponse(Buffer.concat(chunks).toString("utf8"), endpoint, payload), bridgeTiming: details() }); }
				catch (error) {
					if (error instanceof AiNoteError) reject(error);
					else fail("BRIDGE_INVALID_RESPONSE", "桥接响应格式异常");
				}
			});
		});
		req.end(body);
	});
}

export async function routeBridge(root: string, vault: string, name: string, payload: Data, disabled: boolean) {
	const endpoint = endpoints.get(name);
	if (!endpoint) throw new AiNoteError("INVALID_REQUEST", "未知笔记工具");
	const write = endpoint !== "/read" && endpoint !== "/backups/list";
	const info = discover(root, vault);
	if (info && !disabled) {
		if (write && !info.safeWrites) return invalid("桥接尚不支持安全提交，请同步更新插件并重载");
		try { return { result: await callBridge(info.port, info.token, endpoint, payload, write) }; }
		catch (error) {
			if (write || !(error instanceof AiNoteError) ||
				!["BRIDGE_TIMEOUT", "BRIDGE_UNAVAILABLE", "BRIDGE_DISCONNECTED"].includes(error.code)) throw error;
			return { warning: error.message };
		}
	}
	return {};
}
