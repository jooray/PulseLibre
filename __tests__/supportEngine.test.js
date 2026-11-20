import * as E from '../support/engine';
import vectors from '../support/engine-vectors.json';

describe('support ask engine (spec vectors)', () => {
  vectors.cases.forEach(c => {
    it(c.name, () => {
      let s = E.initialState();
      for (const [op, a, b] of c.steps) {
        if (op === 'launch') s = E.onLaunch(s, a);
        else if (op === 'action') for (let i = 0; i < a; i++) s = E.onAction(s);
        else if (op === 'shown') s = E.onShown(s, a);
        else if (op === 'tapped') s = E.onSupportTapped(s);
        else if (op === 'declined') s = E.onDeclined(s);
        else if (op === 'ask') expect(E.shouldAsk(s, a, vectors.trigger)).toBe(b);
      }
    });
  });

  it('corrupt state starts fresh', () => {
    expect(E.parseState('{nope')).toEqual(E.initialState());
    expect(E.parseState('{"activeDays":-1}')).toEqual(E.initialState());
    expect(E.parseState(null)).toEqual(E.initialState());
  });

  it('url carries only language, theme and placement', () => {
    expect(E.checkoutUrl('session-summary', true)).toBe(
      'https://hackyourself.io/support/s/pulselibre?lang=en&theme=dark&ref=session-summary',
    );
  });
});
