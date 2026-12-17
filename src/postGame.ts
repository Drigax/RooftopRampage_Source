/* The post-game menu's state: each player's hovered and selected option and the countdown. Plain data, like Session. */

export enum PostGameOption {
    Rematch = 0,
    Exit = 1
}

/* Options top to bottom, with their labels. Character select joins them once that screen exists. */
export const POST_GAME_OPTIONS: PostGameOption[] = [PostGameOption.Rematch, PostGameOption.Exit];
export const POST_GAME_LABELS: string[] = ["REMATCH", "EXIT"];

export interface PostGameChoice {
    hovered: PostGameOption;
    /* The option the player chose, or null while they are still choosing. A selection is final. */
    selected: PostGameOption | null;
}

export class PostGameMenu {
    /* Seconds before players who have not chosen get their hovered option. */
    static readonly COUNTDOWN = 10;

    readonly choices: PostGameChoice[] = [];
    timeLeft = PostGameMenu.COUNTDOWN;

    /* Every player's cursor starts on Rematch. */
    constructor(playerCount: number) {
        for (let i = 0; i < playerCount; i++) {
            this.choices.push({ hovered: PostGameOption.Rematch, selected: null });
        }
    }

    /* Moves PLAYER's cursor STEP options down (negative is up), stopping at the ends of the list. */
    move(player: number, step: number): void {
        const choice = this.choices[player];
        if (choice.selected !== null) {
            return;
        }
        const index = POST_GAME_OPTIONS.indexOf(choice.hovered) + step;
        choice.hovered = POST_GAME_OPTIONS[Math.max(0, Math.min(POST_GAME_OPTIONS.length - 1, index))];
    }

    /* Selects PLAYER's hovered option, or OPTION when given. */
    select(player: number, option: PostGameOption = this.choices[player].hovered): void {
        const choice = this.choices[player];
        if (choice.selected === null) {
            choice.hovered = option;
            choice.selected = option;
        }
    }

    /* Counts down by ELAPSED seconds; at zero, every player who has not chosen gets their hovered option. */
    tick(elapsed: number): void {
        this.timeLeft = Math.max(0, this.timeLeft - elapsed);
        if (this.timeLeft === 0) {
            this.choices.forEach((choice, player) => this.select(player));
        }
    }

    /* Exit as soon as any player chooses it; Rematch once every player has chosen it; null while undecided. */
    outcome(): PostGameOption | null {
        if (this.choices.some((choice) => choice.selected === PostGameOption.Exit)) {
            return PostGameOption.Exit;
        }
        if (this.choices.every((choice) => choice.selected === PostGameOption.Rematch)) {
            return PostGameOption.Rematch;
        }
        return null;
    }
}
