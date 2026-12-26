/* A session is a run of games between the same two players, from the One Player or Two Players menu choice until a
   player cancels. Its state is plain data, so it can be copied, compared and later sent between netplay peers. */

export enum Character {
    Gunman = 0,
    BladeDancer = 1,
    Bowyer = 2
}

export enum Level {
    Rooftop = 0
}

/* The roster in character select order. Characters that are not playable show as locked tiles; testing characters
   are playable greybox kits, labelled TESTING on their tiles. */
export const CHARACTERS: { name: string, playable: boolean, testing?: boolean }[] = [
    { name: "GUNMAN", playable: true },
    { name: "BLADE DANCER", playable: true, testing: true },
    { name: "BOWYER", playable: true, testing: true }
];

/* Palettes per character, indexed by Character. The gunman's palettes are the Fighter1 and Fighter2 sprite sheets;
   the greybox kits' are their mannequins' colors. */
export const CHARACTER_PALETTE_COUNT: number[] = [2, 2, 2];

/* Levels in level select order. */
export const LEVELS: { name: string }[] = [{ name: "ROOFTOP" }];

export interface SessionPlayer {
    character: Character;
    palette: number;
    /* Games won in this session. */
    score: number;
    isCpu: boolean;
}

export class Session {
    readonly players: SessionPlayer[];
    level: Level = Level.Rooftop;
    /* Index of the player who picks the level for the next game: random for the first game, then the previous game's loser. */
    levelPicker: number;
    gamesPlayed = 0;

    /* Creates a session for PLAYER_COUNT players, the last CPU_COUNT of them CPU-controlled. Each player starts on the
       first character in a palette of its own. RANDOM returns a number in [0, 1) and picks the first level picker. */
    constructor(playerCount: number, cpuCount: number = 0, random: () => number = Math.random) {
        this.players = [];
        for (let i = 0; i < playerCount; i++) {
            this.players.push({
                character: Character.Gunman,
                palette: i % CHARACTER_PALETTE_COUNT[Character.Gunman],
                score: 0,
                isCpu: i >= playerCount - cpuCount
            });
        }
        this.levelPicker = Math.floor(random() * playerCount);
    }

    /* Adds the win to WINNER's score and makes the loser the next level picker. A draw (WINNER null) changes
       neither score nor picker. */
    recordGameResult(winner: number | null): void {
        this.gamesPlayed++;
        if (winner === null) {
            return;
        }
        this.players[winner].score++;
        this.levelPicker = winner === 0 ? 1 : 0;
    }
}
