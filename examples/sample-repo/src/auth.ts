export interface User {
  id: string;
  email: string;
}

export async function authenticate(email: string, password: string): Promise<User | null> {
  if (!email.includes("@")) return null;
  if (password.length < 12) return null;
  return { id: "demo-user", email };
}
