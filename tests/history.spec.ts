import os from 'node:os';
import path from 'node:path';
import {
  NoEffectAdvancor,
  SlientAdvancor,
  SummonPlaceAdvancor,
} from 'koishipro-core.js';
import {
  OcgcoreScriptConstants,
  YGOProMsgSelectEffectYn,
  YGOProMsgSelectIdleCmd,
} from 'ygopro-msg-encode';
import { useYGOProTest } from '../src/create-ygopro-test';

it('records each message and response once across advances between states', async () => {
  await useYGOProTest(
    { ygoproPath: path.join(os.homedir(), 'ygo', 'ygopro'), seed: 17 },
    (ctx) => {
      ctx
        .addCard([
          { code: 28985331, location: OcgcoreScriptConstants.LOCATION_HAND },
          { code: 5560911, location: OcgcoreScriptConstants.LOCATION_DECK },
        ])
        .advance(SlientAdvancor());

      const beforeMessages = [...ctx.allMessages];
      const beforeResponses = [...ctx.allResponses];
      const processed = jest.spyOn(ctx.duel, 'process');
      const sent = jest.spyOn(ctx.duel, 'setResponse');
      ctx.state(YGOProMsgSelectIdleCmd, () => {
        const [card] = ctx.getFieldCard(
          0,
          OcgcoreScriptConstants.LOCATION_HAND,
        );
        return card.summon();
      });
      ctx.advance(SummonPlaceAdvancor(), NoEffectAdvancor());

      const messages = processed.mock.results.flatMap(
        ({ value }) => value.messages ?? [],
      );
      const responses = sent.mock.calls.map(([response]) => response);
      expect(responses.length).toBeGreaterThan(2);
      ctx.state(YGOProMsgSelectEffectYn, () => {
        expect(ctx.currentMessages).toEqual(messages);
        expect(ctx.currentResponses).toEqual(responses);
      });
      expect(ctx.currentMessages).toEqual([]);
      expect(ctx.currentResponses).toEqual([]);
      expect(ctx.allMessages).toEqual([...beforeMessages, ...messages]);
      expect(ctx.allResponses).toEqual([...beforeResponses, ...responses]);
    },
  );
});
