// LiberaCast Cam — AI model for the "maximum quality" background removal: Robust Video Matting (MobileNetV3, fp32 ONNX,
// Lin et al. 2021, GPL-3.0, https://github.com/PeterL1n/RobustVideoMatting). It is not stored in this repository (15 MB):
// LiberaCast downloads the authors' release file once, checks its SHA-256, and keeps it in data/models/.
//
// One adjustment is made to the copy: the three AveragePool nodes are exported with ceil_mode=1, which the WebGPU backend
// of ONNX Runtime Web cannot run. LiberaCast always feeds the model sizes whose pooled sides are even (multiples of 32,
// downsample ratio 0.5), where ceil and floor give the same result, so the flag is set to 0 — the output is identical
// (checked against the CPU backend) and the model runs on the GPU.
import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import { config } from '../config.js';
import { log } from '../events.js';

// fp32 for the browser (WebGPU) and the CPU; fp16 for graphics cards through DirectML (same output, faster).
const RVM = {
  fp32: {
    url: 'https://github.com/PeterL1n/RobustVideoMatting/releases/download/v1.0.0/rvm_mobilenetv3_fp32.onnx',
    sha256: '88d4531297118f595bf2fd60f6f566aec2e559393802d1f436c380f0cbbd2828',
    size: 14975696,
    file: 'rvm_mobilenetv3_fp32_liberacast.onnx',
  },
  fp16: {
    url: 'https://github.com/PeterL1n/RobustVideoMatting/releases/download/v1.0.0/rvm_mobilenetv3_fp16.onnx',
    sha256: '6a0d5ce6cc17702613be548559879b4521ed424cfe14ddc48d1acaa44d616f64',
    size: 7503483,
    file: 'rvm_mobilenetv3_fp16_liberacast.onnx',
  },
};

const dir = () => path.join(config.dataDir, 'models');
export const rvmPath = (precision = 'fp32') => path.join(dir(), RVM[precision].file);

// Sets ceil_mode=0 on every AveragePool (AttributeProto bytes: name "ceil_mode", then field 3 varint i = 1).
function patchCeilMode(buf) {
  const key = Buffer.from('ceil_mode');
  let n = 0;
  for (let i = buf.indexOf(key); i >= 0; i = buf.indexOf(key, i + 1)) {
    if (buf[i + 9] === 0x18 && buf[i + 10] === 0x01) { buf[i + 10] = 0x00; n++; }
  }
  return n;
}

const pending = {};
// Resolves to the local model path, downloading it the first time.
export function ensureRvm(precision = 'fp32') {
  const m = RVM[precision];
  const file = rvmPath(precision);
  if (fs.existsSync(file)) return Promise.resolve(file);
  pending[precision] ||= (async () => {
    log('info', 'cam', `Scarico il modello Robust Video Matting ${precision} (${Math.round(m.size / 1e6)} MB, una volta sola)…`);
    const res = await fetch(m.url, { redirect: 'follow' });
    if (!res.ok) throw new Error(`download del modello non riuscito (${res.status})`);
    const buf = Buffer.from(await res.arrayBuffer());
    const hash = crypto.createHash('sha256').update(buf).digest('hex');
    if (hash !== m.sha256) throw new Error('il modello scaricato non corrisponde (impronta SHA-256 diversa)');
    const patched = patchCeilMode(buf);
    if (patched !== 3) throw new Error(`modello inatteso (${patched} nodi AveragePool)`);
    fs.mkdirSync(dir(), { recursive: true });
    const tmp = `${file}.part`;
    fs.writeFileSync(tmp, buf);
    fs.renameSync(tmp, file);
    log('info', 'cam', `Modello Robust Video Matting ${precision} pronto`);
    return file;
  })().finally(() => { delete pending[precision]; });
  return pending[precision];
}
