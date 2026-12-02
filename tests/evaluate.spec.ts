import { OcgcoreScriptConstants } from 'ygopro-msg-encode';
import { CardHandle } from '../src/card-handle';
import { createYGOProTest, useYGOProTest } from '../src/create-ygopro-test';
import os from 'node:os';
import path from 'node:path';

const replayOptions = {
  ygoproPath: path.join(os.homedir(), 'ygo', 'ygopro'),
  yrp: './tests/test.yrp',
};

describe('Evaluate script.', () => {
  it('should serialize supported values', async () => {
    const test = await createYGOProTest({
      ygoproPath: path.join(os.homedir(), 'ygo', 'ygopro'),
      yrp: './tests/test.yrp',
    });

    const result = test.evaluate(`
local g = Duel.GetFieldGroup(0, LOCATION_MZONE, 0)
local c = g:GetFirst()
return {
  str = "hello",
  num = 42.5,
  bool = true,
  arr = { 1, "two", false },
  obj = { a = 1, b = "two" },
  empty = {},
  card = c,
  group = g,
  unsupported = function() end,
  nested = { { 1 }, { a = "b" } },
}
`);

    expect(result.str).toBe('hello');
    expect(result.num).toBe(42.5);
    expect(result.bool).toBe(true);
    expect(result.arr).toEqual([1, 'two', false]);
    expect(result.obj).toEqual({ a: 1, b: 'two' });
    expect(result.empty).toEqual([]);
    expect(result.unsupported).toBeUndefined();
    expect(result.nested).toEqual([[1], { a: 'b' }]);

    expect(Array.isArray(result.group)).toBe(true);
    expect(result.group.length).toBeGreaterThan(0);

    const first = result.group[0];
    expect(first.controller).toBe(0);
    expect(first.location).toBe(OcgcoreScriptConstants.LOCATION_MZONE);
    expect(first.attack ?? 0).toBeGreaterThan(0);

    expect(result.card).toBeDefined();
    expect(result.card.controller).toBe(0);
    expect(result.card.location).toBe(OcgcoreScriptConstants.LOCATION_MZONE);
    expect(result.card.attack ?? 0).toBeGreaterThan(0);

    test.end();
  });

  it('should serialize nil as null', async () => {
    const test = await createYGOProTest({
      ygoproPath: path.join(os.homedir(), 'ygo', 'ygopro'),
      yrp: './tests/test.yrp',
    });

    const result = test.evaluate(`
return nil
`);

    expect(result).toBeNull();

    test.end();
  });

  it('should throw on script error', async () => {
    const test = await createYGOProTest({
      ygoproPath: path.join(os.homedir(), 'ygo', 'ygopro'),
      yrp: './tests/test.yrp',
    });

    try {
      expect(() =>
        test.evaluate(`
-- intentional lua syntax error
local a =
return a
`),
      ).toThrow(/Script Error:/);
    } finally {
      test.end();
    }
  });

  it('passes arguments to Lua with one-based indices and preserves nil slots', async () => {
    await useYGOProTest(replayOptions, (test) => {
      const text = `汉字🎮\x00\n\r\t"\\9'); error('must remain data') --`;
      const key = 'key"\\\n';
      const items: unknown[] = [false];
      items[2] = { [key]: text };
      const input = { items, value: 42.5, missing: undefined, empty: {} };

      const result = test.evaluate(
        `
        return {
          count = PARAMS.n,
          absent = PARAMS[1] == nil and PARAMS[3] == nil and PARAMS[4] == nil and PARAMS[6] == nil,
          hole = PARAMS[2].items[2] == nil,
          boolean = PARAMS[2].items[1],
          text = PARAMS[2].items[3][PARAMS[5]],
          value = PARAMS[2].value,
          empty = next(PARAMS[2].empty) == nil,
          missing = PARAMS[2].missing == nil,
        }
        `,
        undefined,
        input,
        null,
        undefined,
        key,
        undefined,
      );

      expect(result).toEqual({
        count: 6,
        absent: true,
        hole: true,
        boolean: false,
        text,
        value: 42.5,
        empty: true,
        missing: true,
      });
      expect(test.evaluate('return PARAMS.n')).toBe(0);
      expect(test.evaluate('return _G.PARAMS')).toBeNull();
    });
  });

  it('resolves card handles at their current locations, including nested handles', async () => {
    await useYGOProTest(replayOptions, async (test) => {
      await useYGOProTest(replayOptions, (other) => {
        const location = OcgcoreScriptConstants.LOCATION_MZONE;
        const card = test.getFieldCard(0, location)[0];
        const foreign = other.getFieldCard(0, location)[0];
        const missing = new CardHandle(test, {
          ...card.getLocationInfo(),
          sequence: 20,
        });
        const wrappedSequence = new CardHandle(test, {
          ...card.getLocationInfo(),
          sequence: card.sequence + 256,
        });

        const result = test.evaluate(
          `
          local card = PARAMS[1]
          return {
            code = card:GetCode(),
            nested = PARAMS[2].cards[1] == card,
            missing = PARAMS[2].cards[2] == nil,
            foreign = PARAMS[3] == nil,
            invalid = PARAMS[4] == nil,
            same = card == Duel.GetFieldCard(card:GetControler(), card:GetLocation(), card:GetSequence()),
          }
          `,
          card,
          { cards: [card, missing] },
          foreign,
          wrappedSequence,
        );

        expect(result).toEqual({
          code: card.code,
          nested: true,
          missing: true,
          foreign: true,
          invalid: true,
          same: true,
        });
      });
    });
  });

  it('deletes inputs before user Lua and cleans up results and readers on every call', async () => {
    await useYGOProTest(replayOptions, (test) => {
      const { duel } = test;
      const { ocgcoreWrapper } = duel;
      duel.setRegistryValue('persistent_empty', '');
      duel.setRegistryValue('persistent_value', 'keep');
      const keys = duel.getRegistryKeys().keys.sort();
      const readers = [...ocgcoreWrapper.scriptReaders];
      const preload = duel.preloadScript.bind(duel);
      const checkClean = () => {
        expect(duel.getRegistryKeys().keys.sort()).toEqual(keys);
        expect(duel.getRegistryValue('persistent_empty').text).toBe('');
        expect(duel.getRegistryValue('persistent_value').text).toBe('keep');
        expect(ocgcoreWrapper.scriptReaders).toEqual(readers);
      };

      for (const value of [1, 2, 3]) {
        const probe = jest
          .spyOn(duel, 'preloadScript')
          .mockImplementationOnce((scriptPath) => {
            const inputKeys = duel
              .getRegistryKeys()
              .keys.filter((key) => !keys.includes(key));
            expect(inputKeys).toHaveLength(1);
            duel.setRegistryValue('probe_input_key', inputKeys[0]);
            try {
              preload(scriptPath);
            } finally {
              duel.setRegistryValue('probe_input_key', undefined);
            }
          });
        try {
          expect(
            test.evaluate(
              'return Duel.GetRegistryValue(Duel.GetRegistryValue("probe_input_key")) == nil and PARAMS[1]',
              value,
            ),
          ).toBe(value);
        } finally {
          probe.mockRestore();
        }
        checkClean();
      }

      expect(() => test.evaluate('local a =\nreturn a', 1)).toThrow(
        /Script Error:/,
      );
      checkClean();
      expect(() =>
        test.evaluate('error("intentional runtime error")', 1),
      ).toThrow(/Script Error:/);
      checkClean();

      const noResult = jest
        .spyOn(duel, 'preloadScript')
        .mockImplementationOnce(() => {});
      try {
        expect(() => test.evaluate('return PARAMS[1]', 1)).toThrow(
          'Evaluation failed.',
        );
      } finally {
        noResult.mockRestore();
      }
      checkClean();

      const readFailure = jest
        .spyOn(duel, 'getRegistryValue')
        .mockImplementationOnce(() => {
          throw new Error('read failed');
        });
      try {
        expect(() => test.evaluate('return PARAMS[1]', 1)).toThrow(
          'read failed',
        );
      } finally {
        readFailure.mockRestore();
      }
      checkClean();

      expect(test.evaluate('return PARAMS[1]', 42)).toBe(42);
      checkClean();
    });
  });

  it('rejects unsupported and cyclic arguments before writing to the registry', async () => {
    await useYGOProTest(replayOptions, (test) => {
      const cycle: unknown[] = [];
      cycle.push({ cycle });
      const setRegistryValue = jest.spyOn(test.duel, 'setRegistryValue');
      try {
        for (const input of [cycle, new Date(), () => 1, NaN]) {
          expect(() => test.evaluate('return PARAMS[1]', input)).toThrow(
            TypeError,
          );
        }
        expect(setRegistryValue).not.toHaveBeenCalled();
      } finally {
        setRegistryValue.mockRestore();
      }
    });
  });
});
