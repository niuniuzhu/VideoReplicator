import {missingReferenceIndices, scriptSlots} from "./mv2-script.js";

// The data behind a project's versions: ideas (导演方案) → scripts (revisions keep
// their source's idea) → shot lists (each freezes the images it was cut with).
// The desk shows one working copy at a time; this derives what it needs.

export function projectTree(p) {
  const directions = new Map();
  (p.direction_batches || []).forEach((batch, b) => batch.directions.forEach(d => directions.set(d.id, {...d, batch: b + 1})));
  const scriptAt = n => p.scripts[n - 1];
  // A revision belongs to the direction of the script it was revised from.
  const directionId = n => {
    for (let seen = 0, s = scriptAt(n); s && seen < 50; seen++) {
      const id = s.direction_id || s.adopted_direction?.id;
      if (id) return id;
      s = s.source ? scriptAt(s.source) : null;
    }
    return null;
  };
  const direction = id => directions.get(id) || (() => {
    const n = p.scripts.findIndex((_, i) => directionId(i + 1) === id) + 1;
    return n ? {id, title: scriptAt(n).adopted_direction?.title || "已删除的方案", deleted: true, batch: 0} : null;
  })();
  const scriptsOf = id => p.scripts.flatMap((_, i) => directionId(i + 1) === id ? [i + 1] : []);
  const boardsOf = n => p.boards.flatMap((board, i) => board.script === n ? [i + 1] : []);
  const refs = n => {
    const script = scriptAt(n), slots = scriptSlots(p, n);
    const needed = script?.document?.references || [];
    const ready = slots.filter(s => s.asset && !s.asset.missing).length;
    const missing = needed.length ? missingReferenceIndices(slots, needed).length : (ready ? 0 : 1);
    return {needed: needed.length, ready: needed.length ? needed.length - missing : ready, missing, usable: ready};
  };
  // A storyboard freezes its images; a slot whose image changed since makes it stale.
  const stale = n => {
    const board = p.boards[n - 1], slots = scriptSlots(p, board.script);
    return board.refs.some(ref => {
      const slot = ref.slot_id && slots.find(s => s.slot_id === ref.slot_id);
      return slot?.asset && slot.asset.id !== ref.asset?.id;
    });
  };
  return {directions, scriptAt, directionId, direction, scriptsOf, boardsOf, refs, stale};
}

