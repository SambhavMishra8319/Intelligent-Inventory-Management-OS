import { writeFileSync } from "node:fs";
import QRCode from "qrcode";

/**
 * Video files for Chromium's fake camera (--use-file-for-fake-video-capture): a still picture of a QR code or an
 * EAN-13 barcode, black on white, as YUV4MPEG2 (4:2:0, grey: chroma 128). Lets the browser tests run the real
 * camera path (getUserMedia → ZXing decode) without a physical camera.
 */
const W = 640, H = 480;

/** Shows each picture for `frames` frames (10 a second); Chromium repeats the file. */
function writeY4m(path: string, pictures: Uint8Array[], frames = 10) {
  const chroma = Buffer.alloc((W / 2) * (H / 2), 128);
  const parts: Buffer[] = [Buffer.from(`YUV4MPEG2 W${W} H${H} F10:1 Ip A1:1 C420jpeg\n`)];
  for (const luma of pictures) for (let f = 0; f < frames; f++) parts.push(Buffer.from("FRAME\n"), Buffer.from(luma), chroma, chroma);
  writeFileSync(path, Buffer.concat(parts));
}

function canvas() { return new Uint8Array(W * H).fill(255); }
function fill(img: Uint8Array, x: number, y: number, w: number, h: number) {
  for (let j = y; j < y + h; j++) for (let i = x; i < x + w; i++) if (i >= 0 && i < W && j >= 0 && j < H) img[j * W + i] = 0;
}

/** A blank white picture: nothing to decode. */
export function blankVideo(path: string) { writeY4m(path, [canvas()]); }

/**
 * A QR code at slightly different angles, as from a hand-held camera. ZXing cannot read about one code in ten when the
 * picture is exactly straight and never moves (location ids are random, so the test failed now and then: CI run
 * 51112609349); the same codes are read with a tilt of a degree or more.
 */
export function qrVideo(path: string, text: string) {
  const qr = QRCode.create(text, { errorCorrectionLevel: "M" });
  const n = qr.modules.size, scale = Math.floor(Math.min(W, H) * 0.7 / n);
  writeY4m(path, [0, 2, 5, 8, -3, -6].map((deg) => {
    const cos = Math.cos(deg * Math.PI / 180), sin = Math.sin(deg * Math.PI / 180), img = canvas();
    for (let y = 0; y < H; y++) for (let x = 0; x < W; x++) {
      const u = x + 0.5 - W / 2, v = y + 0.5 - H / 2;
      const c = Math.floor((u * cos + v * sin) / scale + n / 2), r = Math.floor((v * cos - u * sin) / scale + n / 2);
      if (r >= 0 && c >= 0 && r < n && c < n && qr.modules.get(r, c)) img[y * W + x] = 0;
    }
    return img;
  }), 7);
}

const L = ["0001101", "0011001", "0010011", "0111101", "0100011", "0110001", "0101111", "0111011", "0110111", "0001011"];
const R = L.map((p) => [...p].map((b) => (b === "1" ? "0" : "1")).join(""));
const G = R.map((p) => [...p].reverse().join(""));
const PARITY = ["LLLLLL", "LLGLGG", "LLGGLG", "LLGGGL", "LGLLGG", "LGGLLG", "LGGGLL", "LGLGLG", "LGLGGL", "LGGLGL"];

/** EAN-13 with its check digit, from 12 digits. */
export function ean13(digits12: string) {
  const d = [...digits12].map(Number);
  const sum = d.reduce((t, x, i) => t + x * (i % 2 ? 3 : 1), 0);
  return digits12 + String((10 - (sum % 10)) % 10);
}

export function ean13Video(path: string, code: string) {
  const d = [...code].map(Number);
  let bits = "101";
  for (let i = 1; i <= 6; i++) bits += (PARITY[d[0]][i - 1] === "L" ? L : G)[d[i]];
  bits += "01010";
  for (let i = 7; i <= 12; i++) bits += R[d[i]];
  bits += "101";
  const m = 5, x0 = Math.floor((W - bits.length * m) / 2), img = canvas();
  for (let i = 0; i < bits.length; i++) if (bits[i] === "1") fill(img, x0 + i * m, 90, m, 300);
  writeY4m(path, [img]);
}
