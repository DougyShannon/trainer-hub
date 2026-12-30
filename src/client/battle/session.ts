// One battle, run entirely in the browser with Pokémon Showdown's simulator. Against the computer
// the player is "p1" and the computer "p2". Against another trainer each browser runs the same
// battle from the same seed and teams, and the choices travel through the battle room (see
// `remote`). The page reads `lines` (the battle log from the player's point of view) and `request`
// (what the player has to choose next).

import { simLib } from "./simlib";
import { installTracer, type Calc } from "./trace";
import { chooseFor } from "./ai";
import type { AiSkill } from "../../shared/battle/opponents";

/* eslint-disable @typescript-eslint/no-explicit-any */
type Sim = any;

/**
 * The Wild formats bring back Dynamax (from Sword and Shield). Showdown only allows Dynamax in
 * generation 8 battles, so for these formats each side starts with its Dynamax unused and the
 * once-a-battle check is taught to allow it. Z-Moves need nothing extra: any Pokémon holding a
 * Z-Crystal can use one in any generation.
 */
const DYNAMAX_FORMATS = new Set(["gen9customgame", "gen9doublescustomgame"]);
export const hasDynamax = (formatid: string) => DYNAMAX_FORMATS.has(formatid);

const taught = new Set<unknown>();
function allowDynamax(SideClass: Sim) {
  if (taught.has(SideClass)) return;
  taught.add(SideClass);
  const original = SideClass.prototype.canDynamaxNow;
  SideClass.prototype.canDynamaxNow = function (this: Sim) {
    if (this.battle.gen === 9 && hasDynamax(this.battle.format.id) && this.battle.gameType !== "multi") return !this.dynamaxUsed;
    return original.call(this);
  };
}

/**
 * In the Wild formats any Pokémon can use Dark Void. Normally the move fails unless the user is
 * Darkrai, so its check is taught to let anyone through in those formats.
 */
const darkVoidTaught = new Set<unknown>();
function allowDarkVoid(dex: Sim) {
  const move = dex.moves.get("darkvoid");
  if (!move?.exists || darkVoidTaught.has(move)) return;
  darkVoidTaught.add(move);
  const original = move.onTry;
  move.onTry = function (this: Sim, ...args: unknown[]) {
    if (hasDynamax(this.format.id)) return;
    return original?.apply(this, args);
  };
}

export type Side = { name: string; team: string | object[] };

export type Seat = "p1" | "p2";

export type SessionSetup = {
  formatid: string;
  p1: Side;
  p2: Side;
  skill: AiSkill;
  /** Whose side of the battle this browser shows (and plays, unless just watching). */
  perspective?: Seat;
  /**
   * Battling another trainer: the player's checked choice goes here instead of straight into the
   * battle, and comes back in the room's list of choices (see `apply`). There is no computer.
   */
  remote?: { send: (choice: string, rqid: number) => void; forfeit: () => void; watching?: boolean };
};

/** What the player can do right now, straight from the simulator. */
export type Request = {
  wait?: boolean;
  teamPreview?: boolean;
  maxChosenTeamSize?: number;
  forceSwitch?: boolean[];
  active?: {
    moves: { move: string; id: string; pp: number; maxpp: number; target: string; disabled?: boolean | string }[];
    trapped?: boolean;
    maybeTrapped?: boolean;
    canTerastallize?: string;
    /** Champions: the Mega Evolution this Pokémon can turn into this turn. */
    canMegaEvo?: string;
    /** Wild formats: the Z-Move each move slot becomes (null where there isn't one). */
    canZMove?: ({ move: string; target: string } | null)[];
    /** Wild formats: this Pokémon can Dynamax this turn. */
    canDynamax?: boolean;
    /** The Max Moves this Pokémon has while Dynamaxed (or would have). */
    maxMoves?: { maxMoves: { move: string; target: string; disabled?: boolean }[]; gigantamax?: string };
  }[];
  side: {
    name: string;
    id: string;
    pokemon: {
      ident: string;
      details: string;
      condition: string;
      active: boolean;
      stats: Record<string, number>;
      moves: string[];
      baseAbility: string;
      ability?: string;
      item: string;
      teraType?: string;
      terastallized?: string;
      reviving?: boolean;
    }[];
  };
  rqid?: number;
  noCancel?: boolean;
};

export class BattleSession {
  readonly battle: Sim;
  readonly calcs: Calc[] = [];
  /** Log lines from the player's side of the screen (hidden info for the computer's side stays hidden). */
  readonly lines: string[] = [];
  request: Request | null = null;
  error: string | null = null;
  private replaying = false;
  private listeners = new Set<() => void>();
  /** The side this browser shows. */
  readonly me: Seat;
  /** Lines of the room's list of choices already played (battling another trainer). */
  private applied = 0;
  /** The request already answered and sent to the room, so it shows as waiting until the next one. */
  private sentRqid: number | null = null;
  /** Requests the player has had so far. Numbers each one, the same way in every browser. */
  private requests = 0;

  private constructor(readonly setup: SessionSetup, replay?: string[]) {
    this.me = setup.perspective ?? "p1";
    const start = replay?.find((l) => l.startsWith(">start "));
    const startOpts = start ? JSON.parse(start.slice(7)) : { formatid: setup.formatid };
    const lib = simLib(startOpts.formatid ?? setup.formatid);
    // Only the Wild formats need these, and the Champions engine's data can't be changed (it's frozen).
    if (hasDynamax(startOpts.formatid ?? setup.formatid)) {
      allowDynamax(lib.Side);
      allowDarkVoid(lib.Dex);
    }
    this.battle = new lib.Battle({ ...startOpts, send: (type: string, data: unknown) => this.receive(type, data) });
    if (hasDynamax(this.battle.format.id)) {
      // Both players' Dynamax starts unused, set just before the battle sends its first choices.
      const start = this.battle.start;
      this.battle.start = function (this: Sim, ...args: unknown[]) {
        for (const side of this.sides) if (side) side.dynamaxUsed = false;
        return start.apply(this, args);
      };
    }
    this.battle.thMe = this.me;
    installTracer(this.battle, (calc) => this.calcs.push(calc) - 1);
    if (replay) {
      this.replaying = true;
      for (const line of replay) this.replayLine(line);
      this.replaying = false;
      this.applied = replay.length;
    } else {
      this.battle.setPlayer("p1", { name: setup.p1.name, team: setup.p1.team });
      this.battle.setPlayer("p2", { name: setup.p2.name, team: setup.p2.team });
    }
    this.flush();
    this.computerTurn();
  }

  /** Starts a new battle. */
  static start(setup: SessionSetup) {
    return new BattleSession(setup);
  }

  /**
   * A battle against another trainer, from the room's list of lines: the start (format and seed),
   * both players and their teams, then every choice so far.
   */
  static live(setup: SessionSetup, input: string[]) {
    return new BattleSession(setup, input);
  }

  /** Plays the room's newest choices (the list always starts from the beginning of the battle). */
  apply(input: string[]) {
    if (input.length <= this.applied) return;
    for (const line of input.slice(this.applied)) this.replayLine(line);
    this.applied = input.length;
    this.flush();
    this.emit();
  }

  /** The player has answered this request and is waiting for the other trainer. */
  get sent(): boolean {
    return this.sentRqid !== null && this.request?.rqid === this.sentRqid;
  }

  /** Carries on a saved battle by replaying its choices (the same random seed gives the same battle). */
  static resume(setup: SessionSetup, inputLog: string[]) {
    return new BattleSession(setup, inputLog);
  }

  /** Everything needed to carry on later: the seed, teams and every choice so far. */
  get inputLog(): string[] {
    return [...this.battle.inputLog];
  }

  get ended(): boolean {
    return !!this.battle.ended;
  }

  /** "p1", "p2" or "" for a tie, once the battle is over. */
  get winner(): string | null {
    if (!this.battle.ended) return null;
    const w = this.battle.winner;
    if (!w) return "";
    return this.battle.sides.find((s: Sim) => s.name === w)?.id ?? "";
  }

  subscribe(fn: () => void) {
    this.listeners.add(fn);
    return () => {
      this.listeners.delete(fn);
    };
  }

  /** The player's choice, in Showdown's words: "move 1", "move 2 1 terastallize", "switch 3", "team 1234". */
  choose(choice: string): boolean {
    this.error = null;
    const remote = this.setup.remote;
    if (remote) {
      // Check the choice without making it: it only counts once it comes back from the room, so
      // both browsers make the same choices in the same order.
      if (remote.watching || this.sent) return false;
      const side = this.battle.sides[this.me === "p1" ? 0 : 1];
      const ok = side.choose(choice);
      if (!ok) this.error = side.choice.error || "That choice isn't allowed.";
      side.clearChoice();
      if (ok && this.request?.rqid !== undefined) {
        this.sentRqid = this.request.rqid;
        remote.send(choice, this.request.rqid);
      }
      this.emit();
      return ok;
    }
    const ok = this.battle.choose("p1", choice);
    if (!ok) {
      this.error = this.battle.sides[0].choice.error || "That choice isn't allowed.";
      this.battle.sides[0].clearChoice();
    }
    this.flush();
    this.computerTurn();
    this.emit();
    return ok;
  }

  forfeit() {
    if (this.battle.ended) return;
    if (this.setup.remote) return this.setup.remote.forfeit();
    this.battle.forceWin("p2");
    this.flush();
    this.emit();
  }

  private replayLine(line: string) {
    const space = line.indexOf(" ");
    const cmd = line.slice(1, space);
    const rest = line.slice(space + 1);
    if (cmd === "player") {
      const slot = rest.slice(0, 2);
      this.battle.setPlayer(slot, JSON.parse(rest.slice(3)));
    } else if (cmd === "p1" || cmd === "p2") {
      if (!this.battle.choose(cmd, rest)) this.battle.sides[cmd === "p1" ? 0 : 1].clearChoice();
    } else if (cmd === "forcewin") {
      this.battle.forceWin(rest);
    }
  }

  /** The computer chooses whenever it has a choice to make. */
  private computerTurn() {
    if (this.replaying || this.setup.remote) return;
    for (let guard = 0; guard < 20 && !this.battle.ended; guard++) {
      const side = this.battle.sides[1];
      const req = side.activeRequest;
      if (!req || req.wait || side.isChoiceDone()) break;
      let choice = "default";
      try {
        choice = chooseFor(this.battle, 1, req, this.setup.skill);
      } catch (e) {
        console.error("Computer player failed, using a default choice", e);
      }
      if (!this.battle.choose("p2", choice)) {
        side.clearChoice();
        this.battle.choose("p2", "default");
      }
      this.flush();
    }
  }

  private flush() {
    this.battle.sendUpdates();
  }

  private receive(type: string, data: unknown) {
    if (type === "update") {
      const lines = (Array.isArray(data) ? data.join("\n") : String(data)).split("\n");
      for (let i = 0; i < lines.length; i++) {
        const line = lines[i];
        if (line.startsWith("|split|")) {
          // The next line is the private version, the one after the public one.
          const mine = line.slice(7) === this.me;
          this.lines.push(mine ? lines[i + 1] : lines[i + 2]);
          i += 2;
          continue;
        }
        this.lines.push(line);
      }
      this.emit();
    } else if (type === "sideupdate") {
      const text = String(data);
      const nl = text.indexOf("\n");
      const side = text.slice(0, nl);
      const msg = text.slice(nl + 1);
      if (side !== this.me) return;
      if (msg.startsWith("|request|")) {
        const req = JSON.parse(msg.slice(9)) as Request | null;
        // A battle that's already over (opened again to look back) has nothing left to choose.
        if (!req) return;
        this.request = { ...req, rqid: req.rqid ?? ++this.requests };
      } else if (msg.startsWith("|error|")) {
        this.error = msg.slice(7).replace(/^\[[^\]]+\]\s*/, "");
      }
      this.emit();
    }
  }

  private emit() {
    for (const fn of this.listeners) fn();
  }
}

/** Reads a Showdown text team. */
export const importTeam = (text: string, formatid = "gen9ou") => simLib(formatid).Teams.import(text) ?? [];

/** Problems that stop a team being used in a format (empty when it's fine). */
export function checkTeam(formatid: string, team: object[]): string[] {
  try {
    return simLib(formatid).TeamValidator.get(formatid).validateTeam(team as never) ?? [];
  } catch (e) {
    return [(e as Error).message];
  }
}
