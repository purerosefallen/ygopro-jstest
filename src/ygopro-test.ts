import {
  Advancor,
  CardLocation,
  CombinedAdvancor,
  createDuelFromYrp,
  LEN_EMPTY,
  normalizeLuaCoverageName,
  OcgcoreCreateFlags,
  OcgcoreDuel,
  OcgcoreMessageType,
  OcgcoreWrapper,
  StaticAdvancor,
} from 'koishipro-core.js';
import {
  CardData,
  OcgcoreScriptConstants,
  YGOProMsgAnnounceCard,
  YGOProMsgBase,
  YGOProMsgResponseBase,
  YGOProMsgRetry,
} from 'ygopro-msg-encode';
import { YGOProYrp } from 'ygopro-yrp-encode';
import { CardHandle } from './card-handle';
import {
  createEvaluateScript,
  decodeEvaluateResult,
  encodeEvaluateParams,
} from './utility/evaluate-script';
import { formatSnapshot } from './utility/format-snapshot';
import { makeArray, MayBeArray } from 'nfkit';
import { omit } from 'cosmokit';
import { YGOProTestRuntimeOptions } from './ygopro-test-options';
import {
  addLuaCoverageSummary,
  LuaLineCoverage,
  LuaLineCoverageMap,
} from './utility/lua-coverage';

export class YGOProTest {
  duel: OcgcoreDuel;
  currentResponses: Uint8Array[] = [];
  allResponses: Uint8Array[] = [];
  currentMessages: YGOProMsgBase[] = [];
  allMessages: YGOProMsgBase[] = [];
  lastSelectMessage: YGOProMsgResponseBase | null = null;
  private errors: string[] = [];

  private get createFlags() {
    return this.options.coverage ? OcgcoreCreateFlags.EnableLuaCoverage : 0;
  }

  constructor(
    private core: OcgcoreWrapper,
    private options: {
      yrp?: YGOProYrp;
      single?: string;
    } & YGOProTestRuntimeOptions = {},
  ) {
    this.core.setMessageHandler((duel, msg, type) => {
      if (type === OcgcoreMessageType.ScriptError) {
        this.errors.push(msg);
      } else {
        console.log(`Debug: ${msg}`);
      }
    });
    this.createDuel();
    this.checkScriptErrors();
  }

  private createDuelFromYrp() {
    this.duel = createDuelFromYrp(
      this.core,
      this.options.yrp!,
      this.createFlags,
    ).duel;
    this.advance(StaticAdvancor(this.options.yrp!.responses));
  }

  private createDuelFromRaw() {
    this.duel =
      typeof this.options.seed === 'number'
        ? this.core.createDuel(this.options.seed, this.createFlags)
        : this.core.createDuelV2(
            this.options.seed ??
              (() => {
                const seeds: number[] = [];
                for (let i = 0; i < 8; i++) {
                  seeds.push(Math.floor(Math.random() * 0x100000000));
                }
                return seeds;
              })(),
            this.createFlags,
          );
    [0, 1].forEach((player) =>
      this.duel.setPlayerInfo({
        player,
        lp: this.options.playerInfo?.[player]?.startLp ?? 8000,
        startHand: this.options.playerInfo?.[player]?.startHand ?? 0,
        drawCount: this.options.playerInfo?.[player]?.drawCount ?? 0,
      }),
    );
    if (this.options.single) {
      this.evaluate(this.options.single);
    }
    this.duel.startDuel(this.options.opt ?? 0);
    // this.advance(NoEffectAdvancor());
  }

  private createDuel() {
    if (this.options.yrp) {
      this.createDuelFromYrp();
    } else {
      this.createDuelFromRaw();
    }
  }

  private checkScriptErrors() {
    if (!this.errors.length) return;
    const msg = this.errors.map((e) => `Script Error: ${e}`).join('\n');
    this.errors = [];
    throw new Error(msg);
  }

  advance(..._cb: (Advancor | Uint8Array)[]) {
    if (this.ended) {
      throw new Error('Duel has already ended.');
    }
    const cb = CombinedAdvancor(
      ..._cb.map((c) => (c instanceof Uint8Array ? StaticAdvancor(c) : c)),
    );
    // this.currentResponses = [];
    // this.currentMessages = [];
    if (this.lastSelectMessage) {
      const resp = cb(this.lastSelectMessage);
      if (!resp) {
        // that means the caller does not want to respond
        return this;
      }
      this.lastSelectMessage = null;
      this.duel.setResponse(resp);
    }
    while (true) {
      const result = this.duel.process();
      this.checkScriptErrors();
      if (result.raw.length && result.messages?.length) {
        this.currentMessages.push(...result.messages);
      }
      const lastMessage = this.currentMessages[this.currentMessages.length - 1];
      if (result.status === 2) {
        this.ended = true;
        break;
      } else if (lastMessage instanceof YGOProMsgRetry) {
        throw new Error('Got MSG_RETRY.');
      } else if (lastMessage instanceof YGOProMsgResponseBase) {
        const response = cb(lastMessage);
        if (!response) {
          break;
        }
        this.currentResponses.push(response);
        this.duel.setResponse(response);
      }
    }
    this.allMessages.push(...this.currentMessages);
    this.allResponses.push(...this.currentResponses);
    const lastMessage = this.currentMessages[this.currentMessages.length - 1];
    if (lastMessage instanceof YGOProMsgResponseBase) {
      this.lastSelectMessage = lastMessage;
    }
    return this;
  }

  private clearCurrentMessages() {
    this.currentMessages = [];
    this.currentResponses = [];
  }

  state(
    cb: (
      msg: YGOProMsgResponseBase,
    ) => Advancor | Uint8Array | undefined | void,
  ): this;
  state<M extends YGOProMsgResponseBase>(
    msgClass: new (...args: any[]) => M,
    cb: (msg: M) => Advancor | Uint8Array | undefined | void,
  ): this;
  state(
    arg1:
      | ((
          msg: YGOProMsgResponseBase,
        ) => Advancor | Uint8Array | undefined | void)
      | (new (...args: any[]) => YGOProMsgResponseBase),
    arg2?: (
      msg: YGOProMsgResponseBase,
    ) => Advancor | Uint8Array | undefined | void,
  ) {
    const snapshot = this.querySnapshot();
    const msgName =
      this.lastSelectMessage?.constructor?.name ??
      String(this.lastSelectMessage);
    const snapshotText = formatSnapshot(snapshot, (code) =>
      this.duel.ocgcoreWrapper.readCard(code),
    );
    console.log(`Current message: ${msgName}\n${snapshotText}`);
    const advanceFrom = (
      advancorOrResponse: Advancor | Uint8Array | undefined | void,
    ) => {
      this.clearCurrentMessages();
      if (advancorOrResponse == null) {
        return this;
      }
      return this.advance(advancorOrResponse as any);
    };
    if (typeof arg1 === 'function' && arg2 == null) {
      const advancorOrResponse = (
        arg1 as (
          msg: YGOProMsgResponseBase,
        ) => Advancor | Uint8Array | undefined | void
      )(this.lastSelectMessage);
      return advanceFrom(advancorOrResponse);
    }
    const msgClass = arg1 as new (...args: any[]) => YGOProMsgResponseBase;
    const cb = arg2!;
    if (!(this.lastSelectMessage instanceof msgClass)) {
      throw new Error(
        `Expected message of type [${msgClass.name}], but got [${(this.lastSelectMessage as YGOProMsgResponseBase)?.constructor.name || this.lastSelectMessage}].`,
      );
    }
    const advancorOrResponse = cb(
      this.lastSelectMessage as YGOProMsgResponseBase,
    );
    return advanceFrom(advancorOrResponse);
  }

  ended = false;

  end() {
    this.ended = true;
    this.duel.endDuel();
    this.duel.ocgcoreWrapper.finalize();
  }

  private findAvailableFieldSequence(player: number, location: number) {
    const usedSequences = new Set<number>();
    const fieldQuery = this.duel.queryFieldCard(
      {
        player,
        location,
        queryFlag: 0,
      },
      { noParse: true },
    );
    // With queryFlag 0, occupied field slots are LEN_HEADER-sized chunks,
    // but parsed CardQuery would still have flags 0 and look empty.
    const view = new DataView(
      fieldQuery.raw.buffer,
      fieldQuery.raw.byteOffset,
      fieldQuery.raw.byteLength,
    );
    let offset = 0;

    for (
      let sequence = 0;
      sequence <= 4 && offset + 4 <= view.byteLength;
      sequence++
    ) {
      const chunkLength = view.getInt32(offset, true);
      if (chunkLength <= 0) {
        break;
      }
      if (chunkLength > LEN_EMPTY) {
        usedSequences.add(sequence);
      }
      offset += chunkLength;
    }

    for (let i = 0; i <= 4; i++) {
      if (!usedSequences.has(i)) {
        return i;
      }
    }

    throw new Error(
      `No available sequence in location ${location} for player ${player}.`,
    );
  }

  private resolveCardSequence(card: {
    location: number;
    controller?: number;
    sequence?: number;
  }) {
    if (card.sequence != null) {
      return card.sequence;
    }
    if (
      card.location !== OcgcoreScriptConstants.LOCATION_MZONE &&
      card.location !== OcgcoreScriptConstants.LOCATION_SZONE
    ) {
      return 0;
    }
    return this.findAvailableFieldSequence(card.controller ?? 0, card.location);
  }

  addCard(
    card: MayBeArray<{
      code: number;
      location: number;
      controller?: number;
      sequence?: number;
      position?: number;
      owner?: number;
    }>,
  ) {
    const cards = makeArray(card);
    for (const card of cards) {
      const sequence = this.resolveCardSequence(card);
      this.duel.newCard({
        code: card.code,
        location: card.location,
        owner: card.owner ?? card.controller ?? 0,
        player: card.controller ?? 0,
        sequence,
        position:
          card.position ??
          (card.location &
          (OcgcoreScriptConstants.LOCATION_MZONE |
            OcgcoreScriptConstants.LOCATION_GRAVE |
            OcgcoreScriptConstants.LOCATION_REMOVED)
            ? OcgcoreScriptConstants.POS_FACEUP_ATTACK
            : OcgcoreScriptConstants.POS_FACEDOWN_DEFENSE),
      });
      this.checkScriptErrors();
    }
    return this;
  }

  getCard(cardLocation: CardLocation, forced = false) {
    const card = new CardHandle(this, cardLocation);
    const cardQuery = this.duel.queryCard({
      player: cardLocation.controller,
      location: cardLocation.location,
      sequence: cardLocation.sequence,
      queryFlag: 0xefffff,
    });
    if (!cardQuery?.card || cardQuery.card.empty) {
      if (!forced) return undefined;
      card.empty = true;
      return card;
    }
    Object.assign(card, cardQuery.card);
    return card;
  }

  getFieldCard(player: number, s_location: number, o_location: number = 0) {
    const opp = 1 - player;
    const res: CardHandle[] = [];
    for (const query of [
      { player, loc: s_location },
      { player: opp, loc: o_location },
    ]) {
      for (
        let location = OcgcoreScriptConstants.LOCATION_DECK;
        location <= OcgcoreScriptConstants.LOCATION_EXTRA;
        location = location << 1
      ) {
        if ((query.loc & location) === 0) continue;
        const fieldQuery = this.duel.queryFieldCard({
          player: query.player,
          location,
          queryFlag: 0xefffff,
        });
        const cards = fieldQuery.cards;
        if (!cards?.length) continue;
        for (let i = 0; i < fieldQuery.cards.length; i++) {
          const cardData = fieldQuery.cards[i];
          if (!cardData || cardData.empty) continue;
          const card = new CardHandle(this, {
            controller: query.player,
            location,
            sequence: i,
          });
          Object.assign(card, cardData);
          res.push(card);
        }
      }
    }
    return res;
  }

  querySnapshot() {
    const cards = this.getFieldCard(0, 0xff, 0xff).map((card) => {
      const cardInfo = this.duel.ocgcoreWrapper.readCard(card.code ?? 0);
      return {
        ...omit(card, ['tester']),
        name: cardInfo?.name ?? null,
      } as Partial<CardHandle> & { name: string | null };
    });
    const fieldInfo = this.duel.queryFieldInfo();
    const lp = fieldInfo.field.players.map((player) => player.lp);
    const chains = fieldInfo.field.chains;
    return {
      cards,
      lp,
      chains,
    };
  }

  evaluate<T = any>(script: string, ...params: unknown[]): T {
    const resultKey = `__eval_token_${Date.now()}_${Math.random()}__`;
    const input = params.length
      ? encodeEvaluateParams(this, params)
      : undefined;
    const inputKey = input === undefined ? undefined : `${resultKey}:params`;
    const scriptPath = `./script/${resultKey}.lua`;
    const injectScript = createEvaluateScript(script, resultKey, inputKey);
    const reader = (path: string) =>
      path === scriptPath ? injectScript : undefined;
    const { duel } = this;
    const wrapper = duel.ocgcoreWrapper;
    let result: string | undefined;

    try {
      if (inputKey !== undefined) {
        duel.setRegistryValue(inputKey, input);
      }
      wrapper.setScriptReader(reader);
      duel.preloadScript(scriptPath);
      this.checkScriptErrors();
      result = duel.getRegistryValue(resultKey).text;
    } finally {
      const readerIndex = wrapper.scriptReaders.indexOf(reader);
      if (readerIndex !== -1) wrapper.scriptReaders.splice(readerIndex, 1);
      if (inputKey !== undefined) duel.setRegistryValue(inputKey, undefined);
      duel.setRegistryValue(resultKey, undefined);
    }

    if (result === undefined) {
      throw new Error('Evaluation failed.');
    }
    return decodeEvaluateResult(this, result);
  }

  private readCoverageSource(name: string): Uint8Array | null {
    const normalized = normalizeLuaCoverageName(name);
    return (
      this.duel.ocgcoreWrapper.readScript(`./script/${normalized}`) ??
      this.duel.ocgcoreWrapper.readScript(normalized)
    );
  }

  getCoverage(name: string): LuaLineCoverage {
    const coverage = this.duel.getLuaCoverage(name);
    return addLuaCoverageSummary(
      coverage,
      this.readCoverageSource(coverage.file),
    );
  }

  getAllCoverages(): LuaLineCoverageMap {
    const coverages = this.duel.getAllLuaCoverages();
    const result: LuaLineCoverageMap = {};
    for (const [file, coverage] of Object.entries(coverages)) {
      result[file] = addLuaCoverageSummary(
        coverage,
        this.readCoverageSource(file),
      );
    }
    return result;
  }

  clearCoverage(name: string): this {
    this.duel.clearLuaCoverage(name);
    return this;
  }

  clearAllCoverages(): this {
    this.duel.clearAllLuaCoverages();
    return this;
  }

  getLP(player: number) {
    const info = this.duel.queryFieldInfo();
    return info.field.players[player].lp;
  }

  canDeclareCard(code: number, opcodes: number[] | YGOProMsgAnnounceCard) {
    if (opcodes instanceof YGOProMsgAnnounceCard) {
      opcodes = opcodes.opcodes;
    }
    const card = this.duel.ocgcoreWrapper.readCard(code);
    if (!card) {
      return false;
    }
    return new CardData().fromPartial(card).isDeclarable(opcodes);
  }
}
