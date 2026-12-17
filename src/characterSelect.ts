import { SelectionMenu } from "./selectionMenu";
import { CHARACTERS, Character, CHARACTER_PALETTE_COUNT } from "./session";

/* Character select: each player picks a roster tile, left and right, and a palette, up and down. */
export class CharacterSelectMenu extends SelectionMenu {
    /* Each player's palette for the character under their cursor. */
    readonly palettes: number[];

    /* STARTS and PALETTES are each player's starting character and palette. */
    constructor(starts: Character[], palettes: number[]) {
        super(CHARACTERS.length, starts);
        this.palettes = palettes.slice();
    }

    isSelectable(option: number): boolean {
        return super.isSelectable(option) && CHARACTERS[option].playable;
    }

    /* Moving onto another character keeps the palette when that character has it, otherwise its first palette. */
    move(player: number, step: number): void {
        super.move(player, step);
        const count = CHARACTER_PALETTE_COUNT[this.choices[player].hovered];
        if (this.palettes[player] >= count) {
            this.palettes[player] = 0;
        }
    }

    /* Steps PLAYER's palette by STEP, wrapping around the hovered character's palettes. */
    cyclePalette(player: number, step: number): void {
        if (!this.canChoose(player)) {
            return;
        }
        const count = CHARACTER_PALETTE_COUNT[this.choices[player].hovered];
        this.palettes[player] = (this.palettes[player] + step + count) % count;
    }

    /* A player who picks the same character and palette as someone who already chose moves to the next free palette. */
    protected onSelected(player: number): void {
        const character = this.choices[player].selected;
        const count = CHARACTER_PALETTE_COUNT[character];
        const taken = (palette: number) => this.choices.some((choice, other) =>
            other !== player && choice.selected === character && this.palettes[other] === palette);
        for (let tries = 0; tries < count && taken(this.palettes[player]); tries++) {
            this.palettes[player] = (this.palettes[player] + 1) % count;
        }
    }
}
