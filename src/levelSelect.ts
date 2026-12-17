import { SelectionMenu } from "./selectionMenu";
import { LEVELS, Level } from "./session";

/* Level select: only the session's level picker chooses; the cursor starts on the current level. */
export class LevelSelectMenu extends SelectionMenu {
    constructor(playerCount: number, picker: number, current: Level) {
        super(LEVELS.length, new Array(playerCount).fill(current), [picker]);
    }

    get picker(): number {
        return this.choosers[0];
    }

    /* The picked level, or null while the picker is choosing. */
    outcome(): Level | null {
        return this.choices[this.picker].selected;
    }
}
