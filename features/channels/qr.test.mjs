// The QR encoder behind the POS hand-off link. The expected values are
// SHA-256 digests of the module matrices that an independent encoder (the
// Python "qrcode" package, error correction M, byte mode, automatic mask)
// produced for the same texts, one per version from 1 to 10.
import test from "node:test";
import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { inflateSync } from "node:zlib";
import { qrMatrix, qrPng } from "./qr.js";

const digest = (cells) =>
  createHash("sha256")
    .update(
      cells
        .map((row) => row.map((dark) => (dark ? "1" : "0")).join(""))
        .join("\n"),
    )
    .digest("hex")
    .slice(0, 32);

test("QR: the modules match an independent encoder for every supported version", () => {
  for (const [text, version, expected] of [
    ["a", 1, "e8ab680854e4019c4ac89bd0e19dfe1f"],
    ["x".repeat(20), 2, "7ab82bfb94a7f5258aa881a50bccaaac"],
    ["y".repeat(40), 3, "85a0b27c36e2778df844f11dbe081568"],
    [
      "https://test.invalid/f/channels/h/AbCdEfGhIjKlMnOp",
      4,
      "e184aff5758ee9b99c238fda56833127",
    ],
    ["z".repeat(60), 4, "21b4b0ff110ef20fc761303f11d6c743"],
    ["w".repeat(80), 5, "8f1eaf6546f79268f09e0cd13935a961"],
    [
      "https://example.org/" + "q".repeat(90),
      7,
      "c3d4829a95d80a2abeccba34894a623c",
    ],
    // Two bytes per character in UTF-8.
    ["é".repeat(60), 7, "bcc8f366ecec4c08b3e8139425fdc29d"],
    ["k".repeat(140), 8, "2397cbe9532e5874f4b57084c3fe7f53"],
    ["m".repeat(160), 9, "c4e2b42a409f869f92e1c7bdbe099094"],
    ["n".repeat(200), 10, "a99fc2fa0ebcdd60a39332016812768a"],
    ["p".repeat(213), 10, "72b84aa97b1ccb5561346d47a46c77be"],
  ]) {
    const cells = qrMatrix(text);
    assert.equal(cells.length, 17 + 4 * version, text.slice(0, 12));
    assert.equal(digest(cells), expected, text.slice(0, 12));
  }
  assert.throws(() => qrMatrix("p".repeat(214)), /Too long/);
});

test("QR: the PNG is a valid one-bit image with a quiet zone", () => {
  const text = "https://test.invalid/f/channels/h/AbCdEfGhIjKlMnOp";
  const png = qrPng(text, 3);
  assert.deepEqual(
    [...png.subarray(0, 8)],
    [0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a],
  );
  assert.equal(png.subarray(12, 16).toString("latin1"), "IHDR");
  const cells = qrMatrix(text);
  const side = (cells.length + 8) * 3;
  assert.equal(png.readUInt32BE(16), side);
  assert.equal(png.readUInt32BE(20), side);
  assert.equal(png[24], 1); // bit depth
  assert.equal(png[25], 0); // greyscale
  // Read the pixels back and compare them with the modules.
  const length = png.readUInt32BE(33);
  assert.equal(png.subarray(37, 41).toString("latin1"), "IDAT");
  const raw = inflateSync(png.subarray(41, 41 + length));
  const stride = Math.ceil(side / 8) + 1;
  assert.equal(raw.length, stride * side);
  const dark = (x, y) => !(raw[y * stride + 1 + (x >> 3)] & (0x80 >> (x & 7)));
  for (let y = 0; y < side; y++) {
    assert.equal(raw[y * stride], 0); // no filter
    for (let x = 0; x < side; x++)
      assert.equal(
        dark(x, y),
        Boolean(cells[Math.floor(y / 3) - 4]?.[Math.floor(x / 3) - 4]),
      );
  }
  assert.equal(png.subarray(-8, -4).toString("latin1"), "IEND");
});
