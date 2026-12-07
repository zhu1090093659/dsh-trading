import { registerHooks } from 'node:module';

const PER_INSTANCE_SYMBOLS = [
  'Symbol("dsh.scope")',
  'Symbol("@deepseek-ai/dsh-tools.scheduler")',
];

export function normalizeHostSymbols(source) {
  let text = source;
  for (const literal of PER_INSTANCE_SYMBOLS) {
    text = text.split(literal).join(literal.replace('Symbol(', 'Symbol.for('));
  }
  return text;
}

if (typeof registerHooks === 'function') {
  registerHooks({
    load(url, context, nextLoad) {
      const result = nextLoad(url, context);
      if (result.source == null) return result;
      const text = typeof result.source === 'string' ? result.source : Buffer.from(result.source).toString('utf8');
      if (!PER_INSTANCE_SYMBOLS.some((literal) => text.includes(literal))) return result;
      result.source = Buffer.from(normalizeHostSymbols(text), 'utf8');
      return result;
    },
  });
}
