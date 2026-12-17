/**
 * In-memory stand-in for the old Prisma client that `review/webhook-router.ts` imports as `../legacy/db`.
 * It copies the two Prisma behaviours the review depends on:
 * - a `where` key whose value is `undefined` is ignored (it does not filter);
 * - every call is asynchronous, so two requests handled at the same time interleave between awaits.
 * `failNext` makes the next call to one model method throw, to simulate a database error.
 */
export const TransactionStatus = { PENDING: 'PENDING', SUCCESS: 'SUCCESS', FAILED: 'FAILED' } as const;
export const TransactionType = { PAYMENT: 'PAYMENT', PAYOUT: 'PAYOUT', REFUND: 'REFUND' } as const;

type Row = Record<string, any>;
type Where = Record<string, any>;

const tick = () => new Promise<void>((resolve) => setImmediate(resolve));

function matches(row: Row, where: Where = {}): boolean {
  return Object.entries(where).every(([key, cond]) => {
    if (cond === undefined) return true; // Prisma: undefined means "no filter"
    if (cond && typeof cond === 'object' && 'path' in cond && 'equals' in cond) {
      let value: any = row[key];
      for (const p of cond.path as string[]) value = value?.[p];
      return value === cond.equals;
    }
    return row[key] === cond;
  });
}

const failures = new Map<string, Error>();
let seq = 0;

function model(name: string, tables: Map<string, Row[]>) {
  const rows = () => tables.get(name)!;
  const guard = async (op: string) => {
    await tick();
    const key = `${name}.${op}`;
    const err = failures.get(key);
    if (err) {
      failures.delete(key);
      throw err;
    }
  };
  return {
    async findFirst(args: { where?: Where; include?: Record<string, boolean> } = {}) {
      await guard('findFirst');
      const row = rows().find((r) => matches(r, args.where));
      if (!row) return null;
      const out = { ...row };
      if (args.include?.wallet) out.wallet = tables.get('wallet')!.find((w) => w.userId === row.userId) ?? null;
      return out;
    },
    async findUnique(args: { where: Where }) {
      await guard('findUnique');
      const row = rows().find((r) => matches(r, args.where));
      return row ? { ...row } : null;
    },
    async findMany(args: { where?: Where } = {}) {
      await guard('findMany');
      return rows().filter((r) => matches(r, args.where)).map((r) => ({ ...r }));
    },
    async create(args: { data: Row }) {
      await guard('create');
      const row = { id: `${name}_${++seq}`, createdAt: new Date(), ...args.data };
      rows().push(row);
      return { ...row };
    },
    async update(args: { where: Where; data: Row }) {
      await guard('update');
      const row = rows().find((r) => matches(r, args.where));
      if (!row) throw new Error(`${name} not found`);
      Object.assign(row, args.data);
      return { ...row };
    },
  };
}

const tables = new Map<string, Row[]>();
for (const t of ['transaction', 'paymentAccount', 'wallet', 'payoutRequest']) tables.set(t, []);

export const db = {
  transaction: model('transaction', tables),
  paymentAccount: model('paymentAccount', tables),
  wallet: model('wallet', tables),
  payoutRequest: model('payoutRequest', tables),
};

/** Test helpers (not part of the old module). */
export const store = {
  reset() {
    for (const t of tables.values()) t.length = 0;
    failures.clear();
    seq = 0;
  },
  rows(name: 'transaction' | 'paymentAccount' | 'wallet' | 'payoutRequest'): Row[] {
    return tables.get(name)!;
  },
  insert(name: 'transaction' | 'paymentAccount' | 'wallet' | 'payoutRequest', row: Row): Row {
    const full = { id: `${name}_${++seq}`, createdAt: new Date(), ...row };
    tables.get(name)!.push(full);
    return full;
  },
  failNext(name: string, op: string, err = new Error(`simulated ${name}.${op} failure`)) {
    failures.set(`${name}.${op}`, err);
  },
};
