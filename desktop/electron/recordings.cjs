const crypto = require('node:crypto');
const fs = require('node:fs');
const path = require('node:path');

function stamp() {
  const d = new Date();
  const p = (n) => String(n).padStart(2, '0');
  return `${d.getFullYear()}${p(d.getMonth() + 1)}${p(d.getDate())}-${p(d.getHours())}${p(d.getMinutes())}${p(d.getSeconds())}`;
}

/**
 * Writes recordings to disk as they are captured, so a long take doesn't fill
 * memory and a crash loses at most the last second.
 */
function createRecordings(getDir) {
  const open = new Map(); // id -> { file, handle, queue, failed }

  async function start() {
    const dir = getDir();
    await fs.promises.mkdir(dir, { recursive: true });
    const base = `MicMe-${stamp()}`;
    for (let i = 0; i < 1000; i++) {
      const file = path.join(dir, i ? `${base}-${i}.webm` : `${base}.webm`);
      try {
        const handle = await fs.promises.open(file, 'wx');
        const id = crypto.randomUUID();
        open.set(id, { file, handle, queue: Promise.resolve(), failed: null });
        return id;
      } catch (e) {
        if (e.code !== 'EEXIST') throw e;
      }
    }
    throw new Error('Could not create a recording file');
  }

  /** Chunks must land in order, so each write waits for the one before it. */
  async function append(id, bytes) {
    const r = open.get(id);
    if (!r) throw new Error('Recording is not open');
    r.queue = r.queue.then(async () => {
      if (r.failed) return;
      try {
        await r.handle.appendFile(Buffer.from(bytes));
      } catch (e) {
        r.failed = e;
      }
    });
    await r.queue;
    if (r.failed) throw new Error(`Recording stopped: ${r.failed.message}`);
  }

  async function stop(id) {
    const r = open.get(id);
    if (!r) return null;
    open.delete(id);
    await r.queue;
    const { size } = await r.handle.stat();
    await r.handle.close();
    if (size === 0) {
      await fs.promises.rm(r.file, { force: true });
      return null;
    }
    return r.file;
  }

  const closeAll = () => Promise.all([...open.keys()].map((id) => stop(id).catch(() => {})));

  return { start, append, stop, closeAll };
}

module.exports = { createRecordings };
