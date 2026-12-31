// The downloaded pieces of a video, kept in private storage (OPFS) until it is saved, so that a download
// that was cut goes on from there. One small file per piece: it is either whole or it isn't there.

const folder = (jobId) => `parts-${jobId}`;

// Short and stable name for a piece. It leaves out the address, whose access keys change on every visit.
export function partName(track, index, ...details) {
  let a = 0xdeadbeef, b = 0x41c6ce57; // cyrb53
  for (const c of JSON.stringify([track, index, ...details])) {
    a = Math.imul(a ^ c.charCodeAt(0), 2654435761);
    b = Math.imul(b ^ c.charCodeAt(0), 1597334677);
  }
  a = Math.imul(a ^ (a >>> 16), 2246822507) ^ Math.imul(b ^ (b >>> 13), 3266489909);
  b = Math.imul(b ^ (b >>> 16), 2246822507) ^ Math.imul(a ^ (a >>> 13), 3266489909);
  return `${index}-${(4294967296 * (2097151 & b) + (a >>> 0)).toString(36)}`;
}

export const lastName = (url) => new URL(url).pathname.split("/").pop();

// `clear` removes them all, to make room.
export async function openParts(jobId) {
  const root = await navigator.storage.getDirectory();
  const dir = await root.getDirectoryHandle(folder(jobId), { create: true });
  const names = new Set();
  // A write cut halfway leaves only a temporary file.
  for await (const name of dir.keys()) if (!name.endsWith(".crswap")) names.add(name);
  return {
    resumed: names.size > 0,
    has: (name) => names.has(name),
    forget: (name) => names.delete(name),
    clear: () => (names.clear(), removeParts(jobId)),
    async put(name, bytes) {
      const w = await (await dir.getFileHandle(name, { create: true })).createWritable();
      try {
        await w.write(bytes);
        await w.close();
      } catch (e) {
        await w.abort().catch(() => {});
        await dir.removeEntry(name).catch(() => {});
        throw e;
      }
      names.add(name);
    },
    // Null when it isn't there, or is empty because Chrome was closed before it was written.
    async file(name) {
      if (!names.has(name)) return null;
      const file = await dir.getFileHandle(name).then((h) => h.getFile()).catch(() => null);
      if (file?.size) return file;
      names.delete(name);
      return null;
    },
  };
}

// Something may still be writing into it for a moment, and then Chrome refuses to remove it.
export async function removeEntry(name) {
  const root = await navigator.storage.getDirectory();
  for (let tries = 0; ; tries++) {
    try {
      return await root.removeEntry(name, { recursive: true });
    } catch (e) {
      if (e.name === "NotFoundError") return;
      if (tries === 8) return console.warn("could not remove", name, e);
      await new Promise((r) => setTimeout(r, 250));
    }
  }
}

export const removeParts = (jobId) => removeEntry(folder(jobId));

// Removes what is left of downloads that nobody will continue.
export async function sweep(keep) {
  const root = await navigator.storage.getDirectory();
  const kept = new Set(keep.flatMap((id) => [`job-${id}`, folder(id)]));
  const old = [];
  for await (const name of root.keys()) if (/^(job|parts)-/.test(name) && !kept.has(name)) old.push(name);
  for (const name of old) await removeEntry(name);
}
