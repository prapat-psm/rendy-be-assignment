/** Who is calling. Authentication happens before the api layer; these functions trust it. */
export type Ctx = { userId: string };
