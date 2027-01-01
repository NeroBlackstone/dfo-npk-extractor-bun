import { describe, expect, test } from "bun:test";
import {
	decryptPvfData,
	PVF_HEADER_SIZE,
	readPvf,
	readPvfHeader,
} from "./reader";

const FAKE_PVF_PATH = "test/fake.pvf";

describe("PVF header", () => {
	test("readPvfHeader should parse header correctly", async () => {
		const file = Bun.file(FAKE_PVF_PATH);
		const buffer = Buffer.from(await file.arrayBuffer());
		const header = readPvfHeader(buffer);

		expect(header.sizeGUID).toBe(0x24);
		expect(header.GUID.length).toBe(0x24);
		expect(header.fileVersion).toBe(1);
		expect(header.dirTreeLength).toBeGreaterThan(0);
		expect(header.dirTreeChecksum).toBe(0xaabbccdd);
		expect(header.numFilesInDirTree).toBe(4);
	});

	test("readPvfHeader should throw on invalid sizeGUID", () => {
		const badBuffer = Buffer.alloc(56);
		badBuffer.writeInt32LE(0x99, 0); // wrong sizeGUID
		expect(() => readPvfHeader(badBuffer)).toThrow("Invalid PVF header");
	});
});

describe("PVF decryption", () => {
	test("decryptPvfData should be reversible", () => {
		const original = Buffer.from([
			0x01, 0x02, 0x03, 0x04, 0x05, 0x06, 0x07, 0x08,
		]);
		const encrypted = new Uint8Array(original);
		const crc32Val = 0xdeadbeef;

		// 加密（用循环左移模拟）
		const PASSWORD_PVF = 0x81a79011;
		function rotateLeft32(x: number, n: number): number {
			x = x >>> 0;
			return ((x << n) | (x >>> (32 - n))) >>> 0;
		}
		const view = new DataView(encrypted.buffer);
		const key = (PASSWORD_PVF ^ crc32Val) >>> 0;
		for (let i = 0; i < 2; i++) {
			const offset = i * 4;
			const value = view.getUint32(offset, true);
			const enc = (rotateLeft32(value, 6) ^ key) >>> 0;
			view.setUint32(offset, enc, true);
		}

		// 解密
		const decrypted = decryptPvfData(new Uint8Array(encrypted), 8, crc32Val);

		expect(Buffer.from(decrypted)).toEqual(original);
	});
});

describe("PVF reader", () => {
	test("should read correct header", async () => {
		const { header } = await readPvf(FAKE_PVF_PATH);
		expect(header.sizeGUID).toBe(0x24);
		expect(header.fileVersion).toBe(1);
		expect(header.numFilesInDirTree).toBe(4);
		expect(header.dirTreeChecksum).toBe(0xaabbccdd);
	});

	test("should read all file entries", async () => {
		const { entries } = await readPvf(FAKE_PVF_PATH);
		expect(entries.length).toBe(4);
	});

	test("first entry (hello.txt) should have correct metadata", async () => {
		const { entries } = await readPvf(FAKE_PVF_PATH);
		const entry = entries[0]!;
		expect(entry.fileNumber).toBe(0);
		expect(entry.filePath).toBe("test/hello.txt");
		expect(entry.fileLength).toBe(11);
		expect(entry.relativeOffset).toBe(0);
	});

	test("second entry (world.bin) should have correct metadata", async () => {
		const { entries } = await readPvf(FAKE_PVF_PATH);
		const entry = entries[1]!;
		expect(entry.fileNumber).toBe(1);
		expect(entry.filePath).toBe("test/world.bin");
		expect(entry.fileLength).toBe(5);
	});

	test("third entry (character.ai) should be ScriptFile", async () => {
		const { entries, getFileData } = await readPvf(FAKE_PVF_PATH);
		const entry = entries[2]!;
		expect(entry.fileNumber).toBe(2);
		expect(entry.filePath).toBe("test/character.ai");
		const data = await getFileData(entry);
		// ScriptFile 前 2 字节为 0xD0B0
		expect(data.readUInt16LE(0)).toBe(0xd0b0);
	});

	test("fourth entry (move.ani) should be Binary ANI", async () => {
		const { entries, getFileData } = await readPvf(FAKE_PVF_PATH);
		const entry = entries[3]!;
		expect(entry.fileNumber).toBe(3);
		expect(entry.filePath).toBe("test/move.ani");
		const data = await getFileData(entry);
		// ANI 文件以 framesCount (uint16) 开头
		expect(data.length).toBeGreaterThan(2);
		const framesCount = data.readUInt16LE(0);
		expect(framesCount).toBe(2);
	});

	test("getFileData should decrypt hello.txt correctly", async () => {
		const { entries, getFileData } = await readPvf(FAKE_PVF_PATH);
		const data = await getFileData(entries[0]!);
		expect(data.toString("utf-8")).toBe("Hello, PVF!");
	});

	test("getFileData should decrypt world.bin correctly", async () => {
		const { entries, getFileData } = await readPvf(FAKE_PVF_PATH);
		const data = await getFileData(entries[1]!);
		expect(data.length).toBe(5);
		expect([...data]).toEqual([0x01, 0x02, 0x03, 0x04, 0x05]);
	});

	test("absoluteOffset should point past header and dirTree", async () => {
		const { header, entries } = await readPvf(FAKE_PVF_PATH);
		const entry = entries[0]!;
		expect(entry.absoluteOffset).toBe(PVF_HEADER_SIZE + header.dirTreeLength);
	});
});

describe("PVF adaptive decryption key (60 / S2 direct crc32 key)", () => {
	function rotateLeft4(x: number, y: number): number {
		x = x >>> 0;
		return ((x << y) | (x >>> (32 - y))) >>> 0;
	}

	function encryptPvfData(
		data: Uint8Array,
		crc32: number,
		xorMask: number,
	): Uint8Array {
		const paddedLen = (data.length + 3) & 0xfffffffc;
		const out = new Uint8Array(paddedLen);
		out.set(data);
		const view = new DataView(out.buffer);
		const key = (xorMask ^ crc32) >>> 0;
		for (let i = 0; i < paddedLen / 4; i++) {
			const val = view.getUint32(i * 4, true);
			const enc = (rotateLeft4(val, 6) ^ key) >>> 0;
			view.setUint32(i * 4, enc, true);
		}
		return out;
	}

	function buildSyntheticPvf(fileVersion: number, xorMask: number): Buffer {
		const path1 = "equipment/weapon.equ";
		const content1 = Buffer.from("Hello 60/S2 PVF!", "utf-8");
		const crc1 = 0x12345678;
		const encContent1 = encryptPvfData(content1, crc1, xorMask);

		const path2 = "character/fighter.chr";
		const content2 = Buffer.from([0xb0, 0xd0, 0x01, 0x02, 0x03]);
		const crc2 = 0x87654321;
		const encContent2 = encryptPvfData(content2, crc2, xorMask);

		const makeEntry = (
			fileNumber: number,
			filePath: string,
			fileLength: number,
			fileCrc32: number,
			relativeOffset: number,
		) => {
			const pathBuf = Buffer.from(filePath, "ascii");
			const buf = Buffer.alloc(4 + 4 + pathBuf.length + 4 + 4 + 4);
			let off = 0;
			buf.writeUInt32LE(fileNumber, off);
			off += 4;
			buf.writeInt32LE(pathBuf.length, off);
			off += 4;
			pathBuf.copy(buf, off);
			off += pathBuf.length;
			buf.writeInt32LE(fileLength, off);
			off += 4;
			buf.writeUInt32LE(fileCrc32, off);
			off += 4;
			buf.writeInt32LE(relativeOffset, off);
			return buf;
		};

		const rawTree = Buffer.concat([
			makeEntry(0, path1, content1.length, crc1, 0),
			makeEntry(1, path2, content2.length, crc2, encContent1.length),
		]);
		const dirTreeChecksum = 0xdeadbeef;
		const encTree = encryptPvfData(rawTree, dirTreeChecksum, xorMask);

		const header = Buffer.alloc(PVF_HEADER_SIZE);
		header.writeInt32LE(0x24, 0);
		header.writeInt32LE(fileVersion, 40);
		header.writeInt32LE(encTree.length, 44);
		header.writeUInt32LE(dirTreeChecksum, 48);
		header.writeInt32LE(2, 52);

		return Buffer.concat([
			header,
			Buffer.from(encTree),
			Buffer.from(encContent1),
			Buffer.from(encContent2),
		]);
	}

	test("should read and decrypt 60/S2 PVF using direct crc32 key (no XOR constant)", async () => {
		const tmpPath = `${import.meta.dir}/../../.tmp-test-pvf-v60.pvf`;
		await Bun.write(tmpPath, buildSyntheticPvf(68733, 0));
		try {
			const { header, entries, getFileData } = await readPvf(tmpPath);
			expect(header.fileVersion).toBe(68733);
			expect(entries.length).toBe(2);
			expect(entries[0]!.filePath).toBe("equipment/weapon.equ");
			expect(entries[1]!.filePath).toBe("character/fighter.chr");

			const data0 = await getFileData(entries[0]!);
			expect(data0.toString("utf-8")).toBe("Hello 60/S2 PVF!");

			const data1 = await getFileData(entries[1]!);
			expect([...data1]).toEqual([0xb0, 0xd0, 0x01, 0x02, 0x03]);
		} finally {
			await Bun.file(tmpPath).delete();
		}
	});

	test("should still read and decrypt 70-style PVF using PASSWORD_PVF XOR mask", async () => {
		const tmpPath = `${import.meta.dir}/../../.tmp-test-pvf-v70.pvf`;
		await Bun.write(tmpPath, buildSyntheticPvf(48984, 0x81a79011));
		try {
			const { header, entries, getFileData } = await readPvf(tmpPath);
			expect(header.fileVersion).toBe(48984);
			expect(entries.length).toBe(2);
			expect(entries[0]!.filePath).toBe("equipment/weapon.equ");
			const data0 = await getFileData(entries[0]!);
			expect(data0.toString("utf-8")).toBe("Hello 60/S2 PVF!");
		} finally {
			await Bun.file(tmpPath).delete();
		}
	});
});
