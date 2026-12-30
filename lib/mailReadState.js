// lib/mailReadState.js
//
// Mail read state is SHARED (Fred, 2026-12-30): a message is read or unread for
// everyone who can see it. `mail_read_state` keeps one row per (user, message);
// the row whose `user` is SHARED_READER is the message's state (present = read)
// and every query that decides read / unread binds this value. The rows of real
// users are history - who marked it read (opening it unread does), and when last -
// and decide nothing: they feed the reader's "Read by" line only
// (services/mailbox/mailReadService.js). No person has a negative users.user.
'use strict';

const SHARED_READER = -1;

module.exports = { SHARED_READER };
