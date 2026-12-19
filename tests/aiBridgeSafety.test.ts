import { afterEach, describe, expect, it } from "vitest";
import * as fs from "node:fs";
import * as path from "node:path";
import * as crypto from "node:crypto";
import { tmpdir } from "node:os";
import { executeAiNoteCommand } from "../scripts/ai-note-write";
import { AiEditSpool } from "../src/activity/aiEditSpool";
import { AiEditBridgeServer } from "../src/activity/AiEditBridgeServer";
import { defaultAiWritePolicy } from "../src/activity/aiEditProtocol";

const roots: string[] = [];
function makeSpool(): AiEditSpool {
	const root = fs.mkdtempSync(path.join(tmpdir(), "cg-bridge-safety-"));
	roots.push(root);
	fs.mkdirSync(path.join(root, "vault"));
	return new AiEditSpool(fs, path, path.join(root, "spool"), fs.realpathSync(path.join(root, "vault")), crypto);
}

afterEach(() => {
	for (const root of roots.splice(0)) fs.rmSync(root, { recursive: true, force: true });
});

describe("AI 笔记备份完整性", () => {
	it("保存后可读回与原文一致的快照", async () => {
		const spool = makeSpool();
		const content = "# 医学笔记\n需要保留的正文\n";
		const beforeSha256 = crypto.createHash("sha256").update(content, "utf8").digest("hex");
		const id = await spool.saveBackup({
			path: "临床医学/内科学.md", source: "codex", operation: "patch", createdAt: 1_800_000_000_000,
			existed: true, beforeSha256, afterSha256: beforeSha256, beforeBytes: Buffer.byteLength(content), afterBytes: Buffer.byteLength(content),
		}, content);

		expect((await spool.readBackup(id))?.content).toBe(content);
	});

	it("拒绝哈希不匹配的备份，避免恢复损坏正文", async () => {
		const spool = makeSpool();
		const content = "原始内容";
		const id = await spool.saveBackup({
			path: "临床医学/内科学.md", source: "codex", operation: "patch", createdAt: 1_800_000_000_001,
			existed: true, beforeSha256: crypto.createHash("sha256").update(content).digest("hex"), afterSha256: "0".repeat(64),
			beforeBytes: Buffer.byteLength(content), afterBytes: 0,
		}, content);
		const backupPath = path.join(roots[0], "spool", "backups", `${id}.md`);
		fs.writeFileSync(backupPath, "被篡改的备份", "utf8");

		expect(await spool.readBackup(id)).toBeUndefined();
	});

	it("存在待处理写入时跳过旧备份清理", async () => {
		const spool = makeSpool();
		const backupDir = path.join(roots[0], "spool", "backups");
		fs.mkdirSync(backupDir, { recursive: true });
		const content = "x";
		const digest = crypto.createHash("sha256").update(content).digest("hex");
		for (let i = 0; i < 201; i++) {
			const id = `${String(1_800_000_000_000 + i).padStart(13, "0")}-${crypto.randomUUID()}`;
			fs.writeFileSync(path.join(backupDir, `${id}.md`), content);
			fs.writeFileSync(path.join(backupDir, `${id}.meta.json`), JSON.stringify({
				version: 1, id, path: "临床医学/内科学.md", source: "codex", operation: "patch",
				createdAt: 1_800_000_000_000 + i, existed: true, beforeSha256: digest, afterSha256: digest,
				beforeBytes: 1, afterBytes: 1,
			}));
		}
		const journalDir = path.join(roots[0], "spool", "ai-operation-journal");
		fs.mkdirSync(journalDir, { recursive: true });
		fs.writeFileSync(path.join(journalDir, "op.pending"), "pending");

		await spool.pruneBackupsAfterCommit();
		expect(fs.readdirSync(backupDir).filter(name => name.endsWith(".meta.json"))).toHaveLength(201);
	});

	it("保存写前快照期间出现人工输入时拒绝提交", async () => {
		const spool = makeSpool();
		let content = "原文";
		let active = false;
		const file = { path: "临床医学/内科学.md", extension: "md" };
		const vault = {
			getAbstractFileByPath: () => file,
			getMarkdownFiles: () => [file],
			read: async () => content,
			process: async (_file: unknown, update: (current: string) => string) => { content = update(content); return content; },
			modify: async () => { throw new Error("不应调用非原子修改"); },
			create: async () => file,
			createFolder: async () => undefined,
		};
		const saveBackup = spool.saveBackup.bind(spool);
		spool.saveBackup = async (...args) => {
			const id = await saveBackup(...args);
			active = true;
			return id;
		};
		const bridge = new AiEditBridgeServer({
			vault: vault as never,
			spool,
			policy: () => ({
				version: 1, enabled: true, generation: "test", trackedFolders: ["临床医学"], trackedFiles: [],
				excludeWhitespace: true, excludeMarkdownFormatting: false, statisticsFolder: "统计", pluginVersion: "test",
				writePolicy: defaultAiWritePolicy("collection-scope"),
			}),
			saveEvents: async () => undefined,
			checkActiveEditor: () => ({ active }),
		});

		await bridge.start();
		try {
			await expect(executeAiNoteCommand({
				vault: spool.vaultRoot, source: "codex", "spool-root": spool.root,
			}, "write_note", {
				path: file.path, beforeSha256: crypto.createHash("sha256").update(content).digest("hex"), content: "修改后",
			})).rejects.toMatchObject({ code: "NOTE_ACTIVE_IN_EDITOR" });
		} finally { await bridge.stop(); }
		expect(content).toBe("原文");
	});
});
