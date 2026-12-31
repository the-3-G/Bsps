import type { NextRequest } from 'next/server';
import { dispatchCallable } from 'functions';

// Callable endpoint that replaces Cloud Functions on the Spark (free) plan.
// POST /api/<fn> with { data } + optional Authorization: Bearer <idToken>.
export const runtime = 'nodejs';
export const dynamic = 'force-dynamic';

export async function POST(
  request: NextRequest,
  { params }: { params: Promise<{ fn: string }> }
) {
  const { fn } = await params;

  let data: unknown = {};
  try {
    const parsed = await request.json();
    data =
      parsed && typeof parsed === 'object' && 'data' in parsed
        ? (parsed as { data: unknown }).data
        : parsed;
  } catch {
    data = {};
  }

  const header = request.headers.get('authorization') ?? '';
  const token = header.startsWith('Bearer ') ? header.slice(7) : null;

  const { status, body } = await dispatchCallable(fn, data, token);
  return Response.json(body, { status });
}
