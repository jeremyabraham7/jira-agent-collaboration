'use strict';
// Blocks links (pure, no I/O): which links block an issue and which of them are
// still open. Shared by standing() and lib/deps.js (which re-exports them), so
// "blocked" has one definition.

const { blocksName } = require('../config');

// The configured Blocks link type id, or null when only a name is known.
function blocksId(config) {
  const blocks = config && config.links && config.links.blocks;
  return blocks && typeof blocks === 'object' && blocks.id !== undefined && blocks.id !== null ? String(blocks.id) : null;
}

// A link is a Blocks link by id when both the link (board links carry
// `typeId`) and the config have one; otherwise by the configured name (a
// config whose links.blocks has no id yet).
function isBlocks(link, config) {
  const id = blocksId(config);
  if (id && link.typeId !== undefined && link.typeId !== null) return String(link.typeId) === id;
  return link.type === blocksName(config);
}

const blocksLinks = (item, config, direction) => (item.links || []).filter((l) => isBlocks(l, config) && l.direction === direction);

// Links where another issue blocks `item` and has not been closed. A blocker the
// board knows is judged by it, being fresher than the link's own copy.
function openBlockers(item, board, config) {
  return blocksLinks(item, config, 'inward').filter((l) => {
    const known = board && board.byKey[l.key];
    return known ? known.open : l.statusCategory !== 'done';
  });
}

// Links to the issues `item` blocks, open or not.
const blocking = (item, config) => blocksLinks(item, config, 'outward');

// Links from the issues that block `item`, open or not.
const blockedBy = (item, config) => blocksLinks(item, config, 'inward');

module.exports = { openBlockers, blocking, blockedBy };
