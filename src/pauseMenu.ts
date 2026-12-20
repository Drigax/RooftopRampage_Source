import { SelectionMenu } from "./selectionMenu";

/* The pause menu of an offline session: the human player who paused chooses, with no countdown. */

export enum PauseOption {
    Resume = 0,
    CharacterSelect = 1,
    Exit = 2
}

/* Labels top to bottom, indexed by PauseOption. */
export const PAUSE_LABELS: string[] = ["RESUME", "CHARACTER SELECT", "EXIT"];

export class PauseMenu extends SelectionMenu {
    /* PLAYER is the human player who paused; the cursor starts on Resume. */
    constructor(playerCount: number, readonly player: number) {
        super(PAUSE_LABELS.length, new Array(playerCount).fill(PauseOption.Resume), [player]);
    }

    /* The pause menu waits for the player: no countdown. */
    tick(elapsed: number): void {}

    /* The option the player chose, or null while choosing. */
    outcome(): PauseOption | null {
        return this.choices[this.player].selected as PauseOption | null;
    }
}
