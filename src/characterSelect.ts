import { SelectionMenu } from "./selectionMenu";
import { CHARACTERS, Character, CHARACTER_PALETTE_COUNT } from "./session";

/* Character select: each player picks a roster tile, left and right, and a palette, up and down. */
export class CharacterSelectMenu extends SelectionMenu {
    /* The palette each player asked for, kept as they move between characters. */
    readonly preferred: number[];
    /* The palette each player shows and gets: the preferred one when the hovered character has it and no other player
       chose that character in it, otherwise the next free palette (the preferred one when none is free). Fixed once the
       player selects. */
    readonly palettes: number[];

    /* STARTS and PALETTES are each player's starting character and palette. */
    constructor(starts: Character[], palettes: number[]) {
        super(CHARACTERS.length, starts);
        this.preferred = palettes.slice();
        this.palettes = palettes.slice();
        this.resolvePalettes();
    }

    isSelectable(option: number): boolean {
        return super.isSelectable(option) && CHARACTERS[option].playable;
    }

    move(player: number, step: number): void {
        super.move(player, step);
        this.resolvePalettes();
    }

    /* Steps PLAYER's palette by STEP around the hovered character's palettes, skipping palettes another player chose
       for that character. */
    cyclePalette(player: number, step: number): void {
        if (!this.canChoose(player)) {
            return;
        }
        const count = CHARACTER_PALETTE_COUNT[this.choices[player].hovered];
        let palette = this.palettes[player];
        for (let tries = 0; tries < count; tries++) {
            palette = (palette + step + count) % count;
            if (!this.isTaken(player, palette)) {
                break;
            }
        }
        this.preferred[player] = palette;
        this.resolvePalettes();
    }

    protected onSelected(player: number): void {
        this.resolvePalettes();
    }

    /* Whether a player other than PLAYER chose PLAYER's hovered character in PALETTE. */
    private isTaken(player: number, palette: number): boolean {
        const character = this.choices[player].hovered;
        return this.choices.some((choice, other) => other !== player && choice.selected === character && this.palettes[other] === palette);
    }

    /* Recomputes the palette of every player still choosing from their preferred palette and the others' selections. */
    resolvePalettes(): void {
        this.choices.forEach((choice, player) => {
            if (choice.selected !== null) {
                return;
            }
            const count = CHARACTER_PALETTE_COUNT[choice.hovered];
            const start = this.preferred[player] < count ? this.preferred[player] : 0;
            let palette = start;
            for (let tries = 0; tries < count && this.isTaken(player, palette); tries++) {
                palette = (palette + 1) % count;
            }
            this.palettes[player] = this.isTaken(player, palette) ? start : palette;
        });
    }
}
