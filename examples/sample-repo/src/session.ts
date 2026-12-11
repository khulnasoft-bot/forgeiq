import type { User } from "./auth.js";

export function createSession(user: User): string {
  return `session:${user.id}`;
}
