import { decodeHtmlEntities } from './html-entities';

describe('decodeHtmlEntities', () => {
  it.each([
    ['Cuckoo Search via L&amp;#x00E9;vy flights', 'Cuckoo Search via Lévy flights'],
    ['p &lt; 0.05 &amp; q &gt; 1', 'p < 0.05 & q > 1'],
    ['A&#13;B', 'A\rB'],
    ['&#120125;', String.fromCodePoint(120125)],
    ['Tom &ndash; Jerry', 'Tom – Jerry'],
    ['no entities here', 'no entities here'],
    ['AT&T and &unknown; stay', 'AT&T and &unknown; stay'],
  ])('%s', (input, expected) => {
    expect(decodeHtmlEntities(input)).toBe(expected);
  });
});
