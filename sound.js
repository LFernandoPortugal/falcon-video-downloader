// The sounds that say a download ended. The offscreen document plays them, so they are heard from any
// tab or window and even with the browser minimized; the popup imports playSound for its "Probar" button.

// Notes as [frequency in Hz, start in seconds]: going up when it is ready, going down when it failed.
const SOUNDS = {
  done: [[659.25, 0], [880, 0.14], [1318.5, 0.28]],
  error: [[392, 0], [293.66, 0.22]],
};
const RING = 0.7; // seconds each note takes to fade out

export async function playSound(name) {
  const notes = SOUNDS[name] || SOUNDS.done;
  const ctx = new AudioContext();
  try {
    const start = ctx.currentTime + 0.05;
    const ends = notes.map(([frequency, at]) => {
      const note = new OscillatorNode(ctx, { type: "triangle", frequency });
      const volume = new GainNode(ctx, { gain: 0 });
      volume.gain.setValueAtTime(0, start + at);
      volume.gain.linearRampToValueAtTime(0.3, start + at + 0.01);
      volume.gain.exponentialRampToValueAtTime(0.001, start + at + RING);
      note.connect(volume).connect(ctx.destination);
      note.start(start + at);
      note.stop(start + at + RING);
      return new Promise((resolve) => (note.onended = resolve));
    });
    // Without a sound device the notes never end.
    await Promise.race([Promise.all(ends), new Promise((r) => setTimeout(r, 5000))]);
  } finally {
    await ctx.close();
  }
}

if (location.pathname === "/offscreen.html") {
  chrome.runtime.onMessage.addListener((msg) => {
    if (msg.target === "offscreen" && msg.type === "sound") playSound(msg.name).catch((e) => console.warn("sound failed", e));
  });
}
