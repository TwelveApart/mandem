/** @fileoverview The one failure that says something about the Herdr connection: Herdr cannot be used right now. */

export type UnavailableReason = "server_not_running" | "command_missing" | "timeout" | "incompatible" | "unreadable" | "listing_failed";

/** Herdr cannot be used right now. Unlike any other failure, this one says something about the connection. */
export class HerdrUnavailable extends Error {
  constructor(readonly reason: UnavailableReason, message: string) { super(message); }
}
