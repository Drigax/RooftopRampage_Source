import { SelectionMenu } from "./selectionMenu";

/* The post-game menu: what each player wants after a game. */

export enum PostGameOption {
    Rematch = 0,
    CharacterSelect = 1,
    Exit = 2
}

/* Labels top to bottom, indexed by PostGameOption. */
export const POST_GAME_LABELS: string[] = ["REMATCH", "CHARACTER SELECT", "EXIT"];

export class PostGameMenu extends SelectionMenu {
    /* Every player's cursor starts on Rematch. */
    constructor(playerCount: number) {
        super(POST_GAME_LABELS.length, new Array(playerCount).fill(PostGameOption.Rematch));
    }

    /* Exit as soon as any player chooses it. Once everyone has chosen: Rematch when all chose it, otherwise
       character select, which beats rematch. Null while undecided. */
    outcome(): PostGameOption | null {
        if (this.choices.some((choice) => choice.selected === PostGameOption.Exit)) {
            return PostGameOption.Exit;
        }
        if (!this.allChosen()) {
            return null;
        }
        return this.choices.every((choice) => choice.selected === PostGameOption.Rematch) ? PostGameOption.Rematch : PostGameOption.CharacterSelect;
    }
}
