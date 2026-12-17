import { SelectionMenu } from "./selectionMenu";
import { CHARACTERS, Character, CHARACTER_PALETTE_COUNT } from "./session";

/* Character select: each player picks a roster tile, left and right, and a palette, up and down. Human players never
   share a character's palette: the first to choose keeps it. A CPU player gives way to humans: while a human hovers or
   has chosen the CPU's character in the CPU's palette, the CPU shows and gets the next palette no human uses. */
export class CharacterSelectMenu extends SelectionMenu {
    /* The palette each player asked for, kept as they move between characters. */
    readonly preferred: number[];
    /* The palette each player shows and gets: the preferred one when the hovered character has it and no other player
       chose that character in it, otherwise the next free palette (the preferred one when none is free). Fixed once the
       player selects. */
    readonly palettes: number[];
    /* Whether each player is a CPU player, whose palette gives way to human players. */
    readonly cpu: boolean[];

    /* STARTS and PALETTES are each player's starting character and palette; CPU marks the CPU players. */
    constructor(starts: Character[], palettes: number[], cpu: boolean[]) {
        super(CHARACTERS.length, starts);
        this.cpu = cpu.slice();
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

    /* Steps PLAYER's palette by STEP around the hovered character's palettes, skipping palettes another human player
       chose for that character. */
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

    /* Whether PALETTE of PLAYER's character is unavailable to PLAYER: for a human, another human chose that character
       in it; for a CPU, a human hovers or chose that character in it. */
    private isTaken(player: number, palette: number): boolean {
        const character = this.choices[player].hovered;
        const cpu = this.cpu[player];
        return this.choices.some((choice, other) => other !== player && !this.cpu[other]
            && (cpu ? choice.hovered === character : choice.selected === character) && this.palettes[other] === palette);
    }

    /* Recomputes palettes from the preferred ones: humans still choosing against the humans' selections, then every
       CPU player, chosen or not, against the humans' hovered and chosen palettes. */
    resolvePalettes(): void {
        this.choices.forEach((choice, player) => {
            if (!this.cpu[player] && choice.selected === null) {
                this.palettes[player] = this.freePalette(player);
            }
        });
        this.choices.forEach((_, player) => {
            if (this.cpu[player]) {
                this.palettes[player] = this.freePalette(player);
            }
        });
    }

    /* PLAYER's preferred palette for its hovered character when free, otherwise the next free one, or the preferred one
       when none is free (the first palette for a character without the preferred one). */
    private freePalette(player: number): number {
        const count = CHARACTER_PALETTE_COUNT[this.choices[player].hovered];
        const start = this.preferred[player] < count ? this.preferred[player] : 0;
        let palette = start;
        for (let tries = 0; tries < count && this.isTaken(player, palette); tries++) {
            palette = (palette + 1) % count;
        }
        return this.isTaken(player, palette) ? start : palette;
    }
}
