// lib/commTagPalette.js
//
// The colours a conversation tag may have (comm_tags.colour holds the key).
// Fixed, in code: a person picks a key, never CSS. Each key has a class
// `.tg-<key>` in public/comms.html, light and dark
// (tests/commTags.pane.test.js holds the two lists together).
'use strict';

const PALETTE = Object.freeze(['gray', 'red', 'orange', 'yellow', 'green', 'teal', 'blue', 'purple', 'pink']);

module.exports = { PALETTE };
