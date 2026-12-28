import { AdvancedDynamicTexture, Grid, Image, Rectangle, TextBlock, Control } from "@babylonjs/gui";
import { FighterSheet } from "./fighterSprite"
import { GUNMAN_ANIMATIONS } from "./animationData"
import { PLAYER_COLORS } from "./effects";
import { Session, CHARACTERS, Character, LEVELS } from "./session";
import { SelectionMenu } from "./selectionMenu";
import { PostGameMenu, POST_GAME_LABELS } from "./postGame";
import { PauseMenu, PAUSE_LABELS } from "./pauseMenu";
import { CharacterSelectMenu } from "./characterSelect";
import { LevelSelectMenu } from "./levelSelect";
import { BLADE_DANCER_PALETTES } from "./bladeDancer";
import { BOWYER_PALETTES } from "./bowyer";

/* Blockout screens for the session menus: flat panels, text and fighter frames until the art pass. */

const GOLD = "#ffd75e";
const ICON_IDLE_FRAME = 0;
const ICON_SELECTED_FRAME = 121;

/* Player slot colors, matching the health bars. */
function playerColor(player: number): string {
    return (PLAYER_COLORS[player] || PLAYER_COLORS[0]).toHexString();
}

function label(name: string, fontSize: number, text: string = "", color: string = "white"): TextBlock {
    const block = new TextBlock(name, text);
    block.fontFamily = "PressStart2P";
    block.fontSize = fontSize;
    block.color = color;
    block.outlineColor = "black";
    block.outlineWidth = 4;
    return block;
}

function panel(name: string, width: string, height: string): Rectangle {
    const rectangle = new Rectangle(name);
    rectangle.width = width;
    rectangle.height = height;
    rectangle.thickness = 4;
    rectangle.color = "black";
    rectangle.cornerRadius = 8;
    rectangle.background = "rgba(20, 24, 48, 0.82)";
    rectangle.isVisible = false;
    return rectangle;
}

function grid(name: string, rows: number[], columns: number[]): Grid {
    const result = new Grid(name);
    rows.forEach((row) => result.addRowDefinition(row));
    columns.forEach((column) => result.addColumnDefinition(column));
    return result;
}

/* A 32x32 frame of a fighter sprite sheet drawn at SIZE pixels. */
function fighterIcon(name: string, size: string): Image {
    const icon = new Image(name);
    icon.width = size;
    icon.height = size;
    icon.cellWidth = 32;
    icon.cellHeight = 32;
    icon.cellId = ICON_IDLE_FRAME;
    icon.stretch = Image.STRETCH_UNIFORM;
    return icon;
}

/* The sprite sheet for CHARACTER in PALETTE. The gunman's is his index sheet colored with the palette; the greybox
   kits draw as their mannequins; locked characters show the gunman's first palette darkened. */
function fighterSheet(character: Character, palette: number): string {
    if (character === Character.BladeDancer || character === Character.Bowyer) {
        return mannequinSheet(character, palette);
    }
    const sheet = FighterSheet.get(GUNMAN_ANIMATIONS.sprites.sheet);
    return sheet ? sheet.coloredSheetUrl(character === Character.Gunman ? palette : 0) : "";
}

const mannequinSheets = new Map<string, string>();

/* A sheet laid out like the gunman's (8 cells of 32 across) with a greybox kit's mannequin in PALETTE's color: at rest
   in the idle cell, and ready in the selected cell (the blade dancer's blade drawn and raised, the bowyer's bow drawn
   with an arrow nocked). */
function mannequinSheet(character: Character, palette: number): string {
    const key = character + ":" + palette;
    if (mannequinSheets.has(key)) {
        return mannequinSheets.get(key);
    }
    const canvas = document.createElement("canvas");
    canvas.width = 256;
    canvas.height = (Math.floor(ICON_SELECTED_FRAME / 8) + 1) * 32;
    const context = canvas.getContext("2d");
    const palettes = character === Character.Bowyer ? BOWYER_PALETTES : BLADE_DANCER_PALETTES;
    const color = palettes[palette] || palettes[0];
    const css = (scale: number) => `rgb(${Math.round(color.r * 255 * scale)}, ${Math.round(color.g * 255 * scale)}, ${Math.round(color.b * 255 * scale)})`;
    const draw = (cell: number, ready: boolean) => {
        const x = (cell % 8) * 32, y = Math.floor(cell / 8) * 32;
        context.fillStyle = css(0.6);
        context.fillRect(x + 12, y + 21, 3, 9);
        context.fillStyle = css(0.75);
        context.fillRect(x + 17, y + 21, 3, 9);
        context.fillStyle = css(1);
        context.fillRect(x + 11, y + 10, 10, 12);
        context.fillStyle = "rgb(235, 225, 230)";
        context.fillRect(x + 13, y + 4, 6, 5);
        if (character === Character.Bowyer) {
            context.fillStyle = "rgb(46, 31, 26)";
            context.fillRect(x + 10, y + 5, 3, 8);
            context.fillStyle = "rgb(140, 92, 46)";
            if (ready) {
                for (let i = 0; i < 7; i++) context.fillRect(x + 24 - Math.floor(i / 3), y + 8 + i, 2, 1);
                for (let i = 0; i < 7; i++) context.fillRect(x + 22 + Math.floor(i / 3), y + 15 + i, 2, 1);
                context.fillStyle = "rgb(220, 220, 205)";
                context.fillRect(x + 15, y + 15, 12, 1);
            } else {
                context.fillRect(x + 20, y + 14, 2, 12);
            }
        } else {
            context.fillStyle = "rgb(40, 32, 26)";
            context.fillRect(x + 7, y + 17, 12, 2);
            context.fillStyle = "rgb(215, 222, 232)";
            if (ready) {
                for (let i = 0; i < 12; i++) context.fillRect(x + 20 + Math.floor(i * 0.6), y + 14 - i, 2, 1);
            } else {
                context.fillRect(x + 4, y + 19, 12, 1);
            }
        }
    };
    draw(ICON_IDLE_FRAME, false);
    draw(ICON_SELECTED_FRAME, true);
    mannequinSheets.set(key, canvas.toDataURL());
    return mannequinSheets.get(key);
}

/* Clicks the screens report: the option clicked. */
export type OptionClickHandler = (option: number) => void;

/* Base for the session menu screens: one panel, a countdown and the per-player selection bounce. */
abstract class MenuScreen {
    readonly panel: Rectangle;
    protected countdown: TextBlock;
    /* Seconds since each player selected, or null before they select. */
    private _selectedTime: (number | null)[] = [];

    constructor(texture: AdvancedDynamicTexture, name: string, width: string, height: string) {
        this.panel = panel(name, width, height);
        texture.addControl(this.panel);
    }

    protected resetBounce(menu: SelectionMenu): void {
        this._selectedTime = menu.choices.map(() => null);
    }

    /* Scale for PLAYER's selected icon: 1.5 on selection, settling to 1 over 0.25 s. */
    protected bounce(menu: SelectionMenu, player: number, elapsed: number): number {
        if (menu.choices[player].selected === null) {
            return 1;
        }
        this._selectedTime[player] = (this._selectedTime[player] ?? -elapsed) + elapsed;
        return 1 + 0.5 * Math.max(0, 1 - this._selectedTime[player] / 0.25);
    }

    protected updateCountdown(menu: SelectionMenu): void {
        this.countdown.text = String(Math.ceil(menu.timeLeft));
    }

    protected clickable(control: Control, option: number, onClick: OptionClickHandler): void {
        control.isPointerBlocker = true;
        control.hoverCursor = "pointer";
        control.onPointerClickObservable.add(() => onClick(option));
    }
}

/* Post-game: the result, the session score, Rematch / Character select / Exit with each player's icon on the
   option they hover, and the countdown. */
export class PostGameScreen extends MenuScreen {
    private _result: TextBlock;
    private _score: TextBlock;
    private _options: TextBlock[] = [];
    /* Indexed by option, then player. */
    private _icons: Image[][] = [];

    constructor(texture: AdvancedDynamicTexture, onClick: OptionClickHandler) {
        super(texture, "PostGamePanel", "60%", "64%");
        this.panel.top = "6%";
        const layout = grid("PostGameGrid", [0.2, 0.12, ...POST_GAME_LABELS.map(() => 0.17), 0.14], [0.16, 0.68, 0.16]);
        this.panel.addControl(layout);
        this._result = label("PostGameResult", 24);
        layout.addControl(this._result, 0, 1);
        this._score = label("PostGameScore", 16, "", GOLD);
        layout.addControl(this._score, 1, 1);
        POST_GAME_LABELS.forEach((text, option) => {
            const optionLabel = label("PostGameOption" + option, 18, text);
            this.clickable(optionLabel, option, onClick);
            layout.addControl(optionLabel, 2 + option, 1);
            this._options.push(optionLabel);
            this._icons.push([0, 2].map((column, player) => {
                const icon = fighterIcon("PostGameIcon" + option + "Player" + player, "56px");
                layout.addControl(icon, 2 + option, column);
                return icon;
            }));
        });
        this.countdown = label("PostGameCountdown", 16);
        layout.addControl(this.countdown, 2 + POST_GAME_LABELS.length, 1);
    }

    show(result: string, session: Session, menu: PostGameMenu): void {
        this._result.text = result;
        this._score.text = session.players.map((player) => player.score).join(" - ");
        this._icons.forEach((icons) => icons.forEach((icon, player) => {
            icon.source = fighterSheet(session.players[player].character, session.players[player].palette);
        }));
        this.resetBounce(menu);
    }

    update(menu: PostGameMenu, elapsed: number): void {
        menu.choices.forEach((choice, player) => {
            const scale = this.bounce(menu, player, elapsed);
            this._icons.forEach((icons, option) => {
                const icon = icons[player];
                icon.isVisible = choice.hovered === option;
                icon.cellId = choice.selected === option ? ICON_SELECTED_FRAME : ICON_IDLE_FRAME;
                icon.scaleX = icon.scaleY = choice.selected === option ? scale : 1;
            });
        });
        this._options.forEach((optionLabel, option) => {
            optionLabel.color = menu.choices.some((choice) => choice.selected === option) ? GOLD : "white";
        });
        this.updateCountdown(menu);
    }
}

/* Pause: PAUSED, then Resume / Character select / Exit with the pausing player's icon on the option they hover. */
export class PauseScreen extends MenuScreen {
    private _options: TextBlock[] = [];
    private _icons: Image[] = [];

    constructor(texture: AdvancedDynamicTexture, onClick: OptionClickHandler) {
        super(texture, "PausePanel", "50%", "56%");
        const layout = grid("PauseGrid", [0.25, ...PAUSE_LABELS.map(() => 0.25)], [0.2, 0.6, 0.2]);
        this.panel.addControl(layout);
        layout.addControl(label("PauseTitle", 24, "PAUSED"), 0, 1);
        PAUSE_LABELS.forEach((text, option) => {
            const optionLabel = label("PauseOption" + option, 18, text);
            this.clickable(optionLabel, option, onClick);
            layout.addControl(optionLabel, 1 + option, 1);
            this._options.push(optionLabel);
            const icon = fighterIcon("PauseIcon" + option, "56px");
            layout.addControl(icon, 1 + option, 0);
            this._icons.push(icon);
        });
    }

    show(session: Session, menu: PauseMenu): void {
        const player = session.players[menu.player];
        this._icons.forEach((icon) => { icon.source = fighterSheet(player.character, player.palette); });
        this.resetBounce(menu);
    }

    update(menu: PauseMenu, elapsed: number): void {
        const choice = menu.choices[menu.player];
        const scale = this.bounce(menu, menu.player, elapsed);
        this._icons.forEach((icon, option) => {
            icon.isVisible = choice.hovered === option;
            icon.cellId = choice.selected === option ? ICON_SELECTED_FRAME : ICON_IDLE_FRAME;
            icon.scaleX = icon.scaleY = choice.selected === option ? scale : 1;
        });
        this._options.forEach((optionLabel, option) => {
            optionLabel.color = choice.selected === option ? GOLD : "white";
        });
    }
}

/* Character select: a roster row with each player's tag over the tile they hover, a large preview of each player's
   hovered character in their palette at the sides, and the countdown. */
export class CharacterSelectScreen extends MenuScreen {
    private _tiles: Rectangle[] = [];
    private _tileIcons: Image[] = [];
    /* Indexed by tile, then player. */
    private _tags: TextBlock[][] = [];
    private _previews: Image[] = [];
    private _status: TextBlock[] = [];

    constructor(texture: AdvancedDynamicTexture, onClick: OptionClickHandler) {
        super(texture, "CharacterSelectPanel", "84%", "78%");
        const layout = grid("CharacterSelectGrid", [0.14, 0.08, 0.46, 0.14, 0.12], [0.2, 0.6, 0.2]);
        this.panel.addControl(layout);
        layout.addControl(label("CharacterSelectTitle", 24, "CHARACTER SELECT"), 0, 1);

        const tags = grid("CharacterSelectTags", [1], CHARACTERS.map(() => 1 / CHARACTERS.length));
        const tiles = grid("CharacterSelectTiles", [1], CHARACTERS.map(() => 1 / CHARACTERS.length));
        layout.addControl(tags, 1, 1);
        layout.addControl(tiles, 2, 1);
        CHARACTERS.forEach((character, option) => {
            const tile = new Rectangle("CharacterTile" + option);
            tile.width = "92%";
            tile.height = "100%";
            tile.thickness = 4;
            tile.color = "black";
            tile.background = character.playable ? "rgba(255, 255, 255, 0.12)" : "rgba(0, 0, 0, 0.45)";
            this.clickable(tile, option, onClick);
            const tileLayout = grid("CharacterTileGrid" + option, [0.7, 0.3], [1]);
            tile.addControl(tileLayout);
            const icon = fighterIcon("CharacterTileIcon" + option, "80%");
            icon.alpha = character.playable ? 1 : 0.25;
            tileLayout.addControl(icon, 0, 0);
            tileLayout.addControl(label("CharacterTileName" + option, 10, character.name + (!character.playable ? "\nLOCKED" : character.testing ? "\nTESTING" : "")), 1, 0);
            tiles.addControl(tile, 0, option);
            this._tiles.push(tile);
            this._tileIcons.push(icon);
            this._tags.push([0, 1].map((player) => {
                const tag = label("CharacterTag" + option + "P" + (player + 1), 12, "P" + (player + 1), playerColor(player));
                tag.textHorizontalAlignment = player === 0 ? Control.HORIZONTAL_ALIGNMENT_LEFT : Control.HORIZONTAL_ALIGNMENT_RIGHT;
                tag.paddingLeft = tag.paddingRight = "10%";
                tags.addControl(tag, 0, option);
                return tag;
            }));
        });

        [0, 2].forEach((column, player) => {
            const preview = fighterIcon("CharacterPreviewP" + (player + 1), "128px");
            layout.addControl(preview, 2, column);
            this._previews.push(preview);
            const status = label("CharacterStatusP" + (player + 1), 11, "", playerColor(player));
            layout.addControl(status, 3, column);
            this._status.push(status);
        });
        layout.addControl(label("CharacterSelectHint", 9, "LEFT/RIGHT: FIGHTER   UP/DOWN: PALETTE"), 3, 1);
        this.countdown = label("CharacterSelectCountdown", 16);
        layout.addControl(this.countdown, 4, 1);
    }

    show(menu: CharacterSelectMenu): void {
        this.resetBounce(menu);
        /* The screen is built before the gunman's sheet loads, so the tiles take their sheets each time it shows. */
        this._tileIcons.forEach((icon, option) => icon.source = fighterSheet(option, 0));
    }

    /* CPU marks players whose choice the CPU makes. */
    update(menu: CharacterSelectMenu, elapsed: number, cpu: boolean[]): void {
        menu.choices.forEach((choice, player) => {
            const preview = this._previews[player];
            const playable = CHARACTERS[choice.hovered].playable;
            preview.source = fighterSheet(choice.hovered, menu.palettes[player]);
            preview.alpha = playable ? 1 : 0.25;
            preview.cellId = choice.selected !== null ? ICON_SELECTED_FRAME : ICON_IDLE_FRAME;
            preview.scaleX = preview.scaleY = this.bounce(menu, player, elapsed);
            this._status[player].text = (cpu[player] ? "CPU" : "P" + (player + 1)) + "\n\n" +
                (choice.selected !== null ? "READY" : playable ? "PALETTE " + (menu.palettes[player] + 1) : "LOCKED");
            this._tags.forEach((tags) => tags[player].isVisible = false);
            this._tags[choice.hovered][player].isVisible = true;
        });
        this._tiles.forEach((tile, option) => {
            tile.color = menu.choices.some((choice) => choice.selected === option) ? GOLD : "black";
        });
        this.updateCountdown(menu);
    }
}

/* Level select: the level tiles with the picker's color on the hovered one, who is choosing, and the countdown. */
export class LevelSelectScreen extends MenuScreen {
    private _tiles: Rectangle[] = [];
    private _picker: TextBlock;

    constructor(texture: AdvancedDynamicTexture, onClick: OptionClickHandler) {
        super(texture, "LevelSelectPanel", "70%", "70%");
        const layout = grid("LevelSelectGrid", [0.16, 0.56, 0.14, 0.14], [1]);
        this.panel.addControl(layout);
        layout.addControl(label("LevelSelectTitle", 24, "LEVEL SELECT"), 0, 0);
        const tiles = grid("LevelSelectTiles", [1], LEVELS.map(() => 1 / LEVELS.length));
        tiles.width = Math.min(100, 50 * LEVELS.length) + "%";
        layout.addControl(tiles, 1, 0);
        LEVELS.forEach((level, option) => {
            const tile = new Rectangle("LevelTile" + option);
            tile.width = "94%";
            tile.thickness = 6;
            tile.color = "black";
            this.clickable(tile, option, onClick);
            const tileLayout = grid("LevelTileGrid" + option, [0.78, 0.22], [1]);
            tile.addControl(tileLayout);
            const thumbnail = new Image("LevelThumbnail" + option, "./Sprites/RooftopRampagePromo.png");
            thumbnail.stretch = Image.STRETCH_UNIFORM;
            tileLayout.addControl(thumbnail, 0, 0);
            tileLayout.addControl(label("LevelName" + option, 12, level.name), 1, 0);
            tiles.addControl(tile, 0, option);
            this._tiles.push(tile);
        });
        this._picker = label("LevelPicker", 14);
        layout.addControl(this._picker, 2, 0);
        this.countdown = label("LevelSelectCountdown", 16);
        layout.addControl(this.countdown, 3, 0);
    }

    show(menu: LevelSelectMenu, pickerIsCpu: boolean): void {
        this.resetBounce(menu);
        this._picker.text = (pickerIsCpu ? "CPU" : "PLAYER " + (menu.picker + 1)) + " CHOOSES";
        this._picker.color = playerColor(menu.picker);
    }

    update(menu: LevelSelectMenu, elapsed: number): void {
        const choice = menu.choices[menu.picker];
        this._tiles.forEach((tile, option) => {
            tile.color = choice.selected === option ? GOLD : choice.hovered === option ? playerColor(menu.picker) : "black";
        });
        this.updateCountdown(menu);
    }
}
