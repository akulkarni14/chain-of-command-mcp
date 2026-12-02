// Small arithmetic grammar; never executes JavaScript, shell commands or functions.
export function calculate(expression) {
  if (typeof expression !== 'string' || expression.length > 256) throw new Error('Expression too long');
  const tokens = expression.match(/(?:\d+(?:\.\d*)?|\.\d+)(?:[eE][+-]?\d+)?|\*\*|[()+\-*/%]|\S/g) ?? [];
  if (!tokens.length || tokens.length > 128) throw new Error('Invalid expression size');
  let pos = 0;
  const finite = value => { if (!Number.isFinite(value)) throw new Error('Non-finite arithmetic result'); return value; };
  function atom() {
    const token = tokens[pos++];
    if (token === '(') { const value = sum(); if (tokens[pos++] !== ')') throw new Error('Missing closing parenthesis'); return value; }
    if (!/^(?:\d+(?:\.\d*)?|\.\d+)(?:[eE][+-]?\d+)?$/.test(token ?? '')) throw new Error('Invalid arithmetic token');
    return finite(Number(token));
  }
  function power() { const left = atom(); return tokens[pos] === '**' ? (pos++, finite(left ** unary())) : left; }
  function unary() { if (tokens[pos] === '+') { pos++; return unary(); } if (tokens[pos] === '-') { pos++; return -unary(); } return power(); }
  function product() {
    let left = unary();
    while (['*', '/', '%'].includes(tokens[pos])) {
      const op = tokens[pos++], right = unary();
      left = finite(op === '*' ? left * right : op === '/' ? left / right : left % right);
    }
    return left;
  }
  function sum() {
    let left = product();
    while (['+', '-'].includes(tokens[pos])) { const op = tokens[pos++], right = product(); left = finite(op === '+' ? left + right : left - right); }
    return left;
  }
  const result = sum();
  if (pos !== tokens.length) throw new Error('Unexpected arithmetic token');
  return result;
}
