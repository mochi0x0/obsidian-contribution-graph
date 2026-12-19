import { afterEach, describe, expect, it } from "vitest";
import * as fs from "node:fs";
import * as path from "node:path";
import { tmpdir } from "node:os";
import { DiskStore } from "../scripts/ai-note-write";

const roots: string[] = [];

function setup() {
	const root = fs.mkdtempSync(path.join(tmpdir(), "ai-disk-safety-"));
	roots.push(root);
	const vault = path.join(root, "vault");
	const spool = path.join(root, "spool");
	fs.mkdirSync(vault);
	return { vault, spool, store: new DiskStore(vault, spool) };
}

afterEach(() => {
	for (const root of roots.splice(0)) fs.rmSync(root, { recursive: true, force: true });
});

describe("磁盘提交保护", () => {
	it("不覆盖读取后出现的同名空文件", async () => {
		const { vault, store } = setup();
		const before = await store.readNote("new.md");
		const target = path.join(vault, "new.md");
		fs.writeFileSync(target, "", "utf8");
		await expect(store.commitNote("new.md", "agent content", before.revision, {
			operation: "write", source: "test", before, expectedExists: false,
		})).rejects.toMatchObject({ code: "STALE_VERSION" });
		expect(fs.readFileSync(target, "utf8")).toBe("");
	});

	it("替换前发现宿主重新启动则保留原文", async () => {
		const { vault, spool } = setup();
		const target = path.join(vault, "note.md");
		fs.writeFileSync(target, "old");
		let checks = 0;
		const store = new DiskStore(vault, spool, async () => {
			if (++checks === 2) throw new Error("宿主已启动");
		});
		const before = await store.readNote("note.md");
		await expect(store.commitNote("note.md", "new", before.revision)).rejects.toThrow("宿主已启动");
		expect(fs.readFileSync(target, "utf8")).toBe("old");
	});
});
