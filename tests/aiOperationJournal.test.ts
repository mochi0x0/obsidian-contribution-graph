import { afterEach, describe, expect, it } from "vitest";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { AiNoteError } from "../src/activity/aiEditProtocol";
import { reviewInterrupted, runAiOperation, settleAiOperation } from "../src/activity/aiOperationJournal";



const roots: string[] = [];
function makeRoot(): string {
	const root = fs.mkdtempSync(path.join(os.tmpdir(), "cg-operation-journal-"));
	roots.push(root);
	return root;
}
afterEach(() => { for (const root of roots.splice(0)) fs.rmSync(root, { recursive: true, force: true }); });

const request = { operationId: "op-1", path: "Clinical/Note.md", fingerprint: "abc", beforeSha256: "a".repeat(64) };

describe("MCP 写入操作日志", () => {
	it("同一操作完成后重试返回原结果且只执行一次", async () => {
		const root = makeRoot();
		let writes = 0;
		const run = () => runAiOperation(root, request, async () => ({ count: ++writes }));
		expect(await run()).toEqual({ count: 1 });
		expect(await run()).toEqual({ count: 1 });
		expect(writes).toBe(1);
	});

	it("同编号不同请求被拒绝", async () => {
		const root = makeRoot();
		await runAiOperation(root, request, async () => "done");
		await expect(runAiOperation(root, { ...request, fingerprint: "different" }, async () => "bad"))
			.rejects.toThrow(/操作编号/);
	});

	it("运行结果不确定时阻止同路径新操作，重启后仍阻止", async () => {
		const root = makeRoot();
		await expect(runAiOperation(root, request, async () => { throw new Error("connection lost"); })).rejects.toThrow();
		await expect(runAiOperation(root, { ...request, operationId: "op-2" }, async () => "bad"))
			.rejects.toThrow(/结果未知/);
	});

	it("明确未提交且可安全重试的错误解除路径阻塞", async () => {
		const root = makeRoot();
		const error = new AiNoteError("STALE_VERSION", "stale");
		await expect(runAiOperation(root, request, async () => { throw error; })).rejects.toThrow("stale");
		await expect(runAiOperation(root, { ...request, operationId: "op-2" }, async () => "ok")).resolves.toBe("ok");
	});

	it("桥接可回填已确认的终态，且不能结算未登记编号", async () => {
		const root = makeRoot();
		await expect(runAiOperation(root, request, async () => { throw new Error("断连"); })).rejects.toThrow();
		settleAiOperation(root, request.operationId, "committed", { ok: true, afterSha256: "b".repeat(64) });
		await expect(runAiOperation(root, request, async () => "重复执行"))
			.resolves.toEqual({ ok: true, afterSha256: "b".repeat(64) });
		expect(() => settleAiOperation(root, "unregistered", "not_committed")).toThrow(/未找到/);
	});

	it("在线桥接全量重读时，仅在无在途操作的情况下解除常驻进程遗留的 .pending", async () => {
		const root = makeRoot();
		await expect(runAiOperation(root, request, async () => { throw new Error("断连"); })).rejects.toThrow();
		// 仍在途：不解除
		const stillActiveMsg = reviewInterrupted(root, request.path, "b".repeat(64), new Set([request.operationId]));
		expect(stillActiveMsg).toMatch(/仍在桥接侧执行/);
		await expect(runAiOperation(root, { ...request, operationId: "op-2" }, async () => "bad"))
			.rejects.toThrow(/结果未知/);
		// 桥接侧已无在途操作：即便当前 MCP 进程仍存活，也结算为 reviewed 并解除阻塞
		const settledMsg = reviewInterrupted(root, request.path, "b".repeat(64), new Set());
		expect(settledMsg).toMatch(/已无在途操作/);
		await expect(runAiOperation(root, { ...request, operationId: "op-2" }, async () => "ok"))
			.resolves.toBe("ok");
		// 旧 operationId 不能再重放
		await expect(runAiOperation(root, request, async () => "replay"))
			.rejects.toThrow(/操作编号/);
	});
});
