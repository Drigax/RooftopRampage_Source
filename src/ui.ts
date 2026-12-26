import { Game } from "./game"
import { Player } from "./player"
import { Gunman } from "./gunman"
import { AdvancedDynamicTexture, Grid, Image, GUI3DManager, Button, Control, TextBlock, Ellipse, Rectangle, StackPanel } from "@babylonjs/gui"
import { PLAYER_COLORS } from "./effects"
import { PostGameMenu } from "./postGame"
import { CharacterSelectMenu } from "./characterSelect"
import { LevelSelectMenu } from "./levelSelect"
import { Session } from "./session"
import { PostGameScreen, PauseScreen, CharacterSelectScreen, LevelSelectScreen } from "./menuScreens"
import { PauseMenu } from "./pauseMenu"
import { StaticSound } from "@babylonjs/core/AudioV2"
import { loadSound } from "./audio"
import { DeviceType } from "@babylonjs/core/DeviceInput"
import { Effect } from "@babylonjs/core/Materials"
import { PostProcess } from "@babylonjs/core/PostProcesses"
import { ShaderLanguage } from "@babylonjs/core/Materials/shaderLanguage"
import { CRT_SHADER_NAME } from "./shaders/crt"
import { Scene } from "@babylonjs/core/scene"
import { TransformNode } from "@babylonjs/core/Meshes"
import { Observable } from "@babylonjs/core/Misc"
import { TouchGamepad } from "./touchGamepad"
import { Vector2, Vector3 } from "@babylonjs/core/Maths"

export class GameUI {
    private _game : Game;

    private _guiOverlayTexture: AdvancedDynamicTexture;

    private _confirmSound: StaticSound | null;
    private _cancelSound: StaticSound | null;

    /* Controls */
    /* start menu / main menu */
    private _startMenuControls: Control[] = [];
    private _mainMenuControls: Control[] = [];
    private _battleUiControls: Control[] = [];
    /* Per player: one pip per stock, filled while the stock remains, and the session's win count. */
    private _stockPips: Rectangle[][] = [];
    private _scoreLabels: TextBlock[] = [];
    /* Per player: one placeholder box per bullet at the inner end of the row under the health bar; loaded boxes are
       yellow, spent ones brown. */
    private _ammoPips: Rectangle[][] = [];
    private static readonly AMMO_LOADED = "#f2c230";
    private static readonly AMMO_SPENT = "#4a2e14";
    /* Per player: shown in place of the ammo boxes while reloading, a bar filling with reload progress behind
       "RELOADING..." letters that hop in a wave. */
    private _reloadPanels: { panel: Rectangle, ammoRow: StackPanel, fill: Rectangle, letters: TextBlock[], time: number,
        meterDots: StackPanel, dots: TextBlock[] }[] = [];
    /* Session menu screens (src/menuScreens.ts). */
    postGameScreen: PostGameScreen;
    pauseScreen: PauseScreen;
    characterSelectScreen: CharacterSelectScreen;
    levelSelectScreen: LevelSelectScreen;
    private _howToPlayControls: Control[] = [];
    private _creditsControls: Control[] = [];
    private _mainMenuButtonGrid: Grid;
    private _startScreenImage: Image;
    private _startScreenText: TextBlock;
    private _onlineButton: Button;
    private _onlineCountLabel: TextBlock;
    private _mainMenuNoticeLabel: TextBlock;
    private _onlineAvailable = false;
    /* The online screen: the search's status over the credits background, with Cancel (Back after a failure). */
    private _onlineControls: Control[] = [];
    private _onlineFocus: { button: Button, activate: () => void }[] = [];
    private _onlineStatusLabel: TextBlock;
    private _onlineFailed = false;
    private _onePlayerButton: Button;
    private _twoPlayerButton: Button;
    private _howToPlayButton: Button;
    private _creditsButton: Button;
    private _player1ConnectivityInformationGrid: Grid;
    private _player1NameLabel: TextBlock;
    private _player1DeviceLabel: TextBlock;
    private _player2ConnectivityInformationGrid: Grid;
    private _player2NameLabel: TextBlock;
    private _player2DeviceLabel: TextBlock;

    /* battle ui */
    private _playerHealthBarGrid: Grid;
    private _player1HealthNameLabel: TextBlock;
    private _player1HealthBarBorder: Image;
    private _player1HealthBarBackground: Image;
    private _player1HealthBarFill: Image;
    private _player2HealthNameLabel: TextBlock;
    private _player2HealthBarBorder: Image;
    private _player2HealthBarBackground: Image;
    private _player2HealthBarFill: Image;
    private _gameOverImage : Image;

    /* credits */
    private _creditsMenuBackgroundImage : Image;
    private _creditsLabel: TextBlock;
    private _creditsBackButton: Button;

    /* sounds */
    private _selectSound : StaticSound | null = null;

    /* virtual joystick */
    private _touchJoystick : TouchGamepad;

    /* postProcessEffects */
    private _screenCurvatureOn : Vector2 = new Vector2(4.0, 4.0);
    private _scanLineOpacityOn : Vector2 = new Vector2(0.25, 0.25);
    private _vignetteOpacityOn : number = 1;
    private _brightnessOn : number = 1.5;
    private _vignetteRoundnessOn : number = 1;

    private _screenCurvatureOff : Vector2 = new Vector2(100.0, 100.0);
    private _scanLineOpacityOff : Vector2 = new Vector2(0, 0);
    private _vignetteOpacityOff : number = 0;
    private _brightnessOff : number = 1;
    private _vignetteRoundnessOff : number = 100;

    private _screenCurvature : Vector2 = new Vector2();
    private _scanLineOpacity : Vector2 = new Vector2();
    private _vignetteOpacity : number = 0;
    private _brightness : number = 0;
    private _vignetteRoundness : number = 0;

    private _crtShaderEnabled : boolean = false;
    private _shaderToggleTimeout : boolean = false;
    private _shaderToggleTimeoutDuration : number = 333; //duration in ms

    /* Fires with the new state whenever the CRT shader effect is turned on or off. */
    public readonly onCRTShaderEffectChangedObservable : Observable<boolean> = new Observable<boolean>();

    private _noDeviceConnectedText: string = "Press Any Button To Join!";

    /* Menu focus: on the main menu and credits screens one button is focused, shown with a gold outline. A stick, the
       D-pad or W and S move the focus (Game.pollMenuFocus), mouse hover moves it too, and a confirm press or a click
       activates the button. FOCUS_SERIAL counts screen changes, so Game can ignore a press held over from the last one. */
    private _focusButtons: { button: Button, activate: () => void }[] = [];
    private _focusIndex = 0;
    private _mainMenuFocus: { button: Button, activate: () => void }[] = [];
    private _creditsFocus: { button: Button, activate: () => void }[] = [];
    public focusSerial = 0;
    private static readonly FOCUS_COLOR = "#ffd75e";

    constructor (game: Game){
        this._game = game;
        this._guiOverlayTexture = AdvancedDynamicTexture.CreateFullscreenUI(
            "gameUIOverlay",
            true,
            this._game.gameScene
          );
        this._fitGuiToCanvas();
        this._game.engine.onResizeObservable.add(() => this._fitGuiToCanvas());

        this.loadSounds();
        this.createStartMenu();
        this.createMainMenu();
        this.createBattleUI();
        this.createCreditsMenu();
        this.createHowToPlayMenu();
        this.hideGui();
    }

    /* The canvas width, in CSS pixels, that the GUI's pixel sizes are laid out for: the page's largest canvas. */
    public static readonly GUI_DESIGN_WIDTH = 1100;
    /* The smallest GUI scale, which keeps text readable on a phone. */
    public static readonly GUI_MIN_SCALE = 0.5;

    /* The GUI's scale: the canvas's CSS width over GUI_DESIGN_WIDTH, between GUI_MIN_SCALE and 1. */
    public guiScale(): number {
        const width = this._game.engine.getRenderingCanvas()?.clientWidth || GameUI.GUI_DESIGN_WIDTH;
        return Math.min(1, Math.max(GameUI.GUI_MIN_SCALE, width / GameUI.GUI_DESIGN_WIDTH));
    }

    /* Scales the GUI's pixel sizes by guiScale. A canvas narrower than GUI_DESIGN_WIDTH renders at the device's pixel
       ratio, up to 2, so the scaled-down text stays sharp; a wider one renders one pixel per CSS pixel. */
    private _fitGuiToCanvas(): void {
        const engine = this._game.engine;
        const canvas = engine.getRenderingCanvas();
        if (!canvas || canvas.clientWidth === 0) {
            return;
        }
        const ratio = canvas.clientWidth < GameUI.GUI_DESIGN_WIDTH ? Math.min(window.devicePixelRatio || 1, 2) : 1;
        if (engine.getHardwareScalingLevel() !== 1 / ratio) {
            /* Resizes the engine, which calls this again with the ratio in place. */
            engine.setHardwareScalingLevel(1 / ratio);
            return;
        }
        this._guiOverlayTexture.idealWidth = canvas.clientWidth / this.guiScale();
        this._guiOverlayTexture.idealHeight = 0;
        this._fitCreditsText();
    }

    /* The page position, in CSS pixels, of the centre of the GUI control named NAME, or null when it is missing or hidden. */
    public controlCenter(name: string): { x: number, y: number } | null {
        const control = this._guiOverlayTexture.getControlByName(name);
        const canvas = this._game.engine.getRenderingCanvas();
        if (!control || !control.isVisible || !canvas) {
            return null;
        }
        const rect = canvas.getBoundingClientRect();
        const scale = rect.width / this._game.engine.getRenderWidth();
        return { x: rect.left + control.centerX * scale, y: rect.top + control.centerY * scale };
    }

    /* The credits' largest font size; _fitCreditsText shrinks it until the text fits. */
    private static readonly CREDITS_FONT_SIZE = 12;

    /* Sets the credits' font to the largest size, in half-pixel steps from CREDITS_FONT_SIZE down to 4, at which the
       wrapped text fits its box. PressStart2P is monospaced, so a line holds the box's width over the font size in
       characters, and each line takes 1.7 times the font size (the face draws about 1.6); a word too long for a line makes the size too large. */
    private _fitCreditsText(): void {
        const canvas = this._game.engine.getRenderingCanvas();
        const label = this._creditsLabel;
        if (!label || !canvas || canvas.clientWidth === 0) {
            return;
        }
        const idealWidth = this._guiOverlayTexture.idealWidth;
        const boxWidth = idealWidth * 0.74;
        const boxHeight = idealWidth * (canvas.clientHeight / canvas.clientWidth) * 0.8;
        const paragraphs = label.text.split("\n").map((line) => line.split(" ").filter((word) => word.length > 0));
        const longest = Math.max(...paragraphs.map((words) => Math.max(0, ...words.map((word) => word.length))));
        const lineCount = (columns: number) => paragraphs.reduce((count, words) => {
            let lines = 1, used = 0;
            for (const word of words) {
                const needed = used === 0 ? word.length : used + 1 + word.length;
                if (needed > columns && used > 0) {
                    lines++;
                    used = word.length;
                } else {
                    used = needed;
                }
            }
            return count + lines;
        }, 0);
        let size = GameUI.CREDITS_FONT_SIZE;
        while (size > 4 && (longest * size > boxWidth || lineCount(Math.floor(boxWidth / size)) * size * 1.7 > boxHeight)) {
            size -= 0.5;
        }
        label.fontSize = size;
    }

    private loadSounds(){
        this._game.audioReady.then(({ engine }) => loadSound("MenuSelectSound", "./Sounds/8bitSlap.wav", {}, engine)).then((sound) => {
            this._selectSound = sound;
        }, () => { /* Game.loadSounds reports the missing Web Audio. */ });
    }

    public hideGui() {
        this.setFocusButtons([]);
        this._guiOverlayTexture.executeOnAllControls(control =>{
            /* don't hide the root container */
            if (control.parent != null){
                control.isVisible = false;
            }
        });
    }

    private showControls(controls: Control[]){
        controls.forEach((control) => {
            control.isVisible = true;
            control.getDescendants().forEach((descendant) => {
                descendant.isVisible = true;
            });
        });
    }

    public createStartMenu(){
        this._startScreenImage = new Image("StartScreenImage", "./Sprites/RooftopRampageTitle.png");
        this._startScreenText
        this._startMenuControls.push(this._startScreenImage);
        this._guiOverlayTexture.addControl(this._startScreenImage);
        this._startScreenText = new TextBlock("StartScreenText", "Press ANY BUTTON to start!");
        this._startScreenText.fontFamily = "PressStart2P";
        this._startScreenText.fontSize = 24;
        this._startScreenText.top = "30%";
        this._startScreenText.height = "25%";
        this._guiOverlayTexture.addControl(this._startScreenText);
        this._startMenuControls.push(this._startScreenText);
    }

    public showStartMenu(){
        this.hideGui();
        this.showControls(this._startMenuControls);
    }

    public createMainMenu(): void {
        /* One Player Button initialization */
        this._mainMenuControls.push(this._startScreenImage);
        this._mainMenuButtonGrid = new Grid("Grid_MainMenuButtons");
        this._mainMenuButtonGrid.top = "-1%"
        this._mainMenuButtonGrid.verticalAlignment = Control.VERTICAL_ALIGNMENT_BOTTOM;
        this._mainMenuButtonGrid.height = 0.4;
        this._mainMenuButtonGrid.width = 1;
        this._mainMenuButtonGrid.fontFamily = "PressStart2P";
        this._mainMenuButtonGrid.addColumnDefinition(0.3);
        this._mainMenuButtonGrid.addColumnDefinition(0.033);
        this._mainMenuButtonGrid.addColumnDefinition(0.25);
        this._mainMenuButtonGrid.addColumnDefinition(0.033);
        this._mainMenuButtonGrid.addColumnDefinition(0.3);
        this._mainMenuButtonGrid.addRowDefinition(0.25);
        this._mainMenuButtonGrid.addRowDefinition(0.25);
        this._mainMenuButtonGrid.addRowDefinition(0.25);
        this._mainMenuButtonGrid.addRowDefinition(0.25);
        this._guiOverlayTexture.addControl(this._mainMenuButtonGrid);
        this._mainMenuControls.push(this._mainMenuButtonGrid);


        /* Online: one local player against a player found through the matchmaking server. Enabled while the server
           is reachable and one local player is connected. */
        this._onlineButton = Button.CreateImageWithCenterTextButton("Button_Online", "Online", "./Sprites/OnlineButton.png");
        this._onlineButton.paddingTop = 0;
        this._onlineButton.paddingBottom = 3;
        this._onlineButton.textBlock.paddingLeft = "16%";
        this._onlineButton.textBlock.fontSize = 14;
        this._onlineButton.textBlock.fontFamily = "PressStart2P";
        this._onlineButton.color = "transparent";
        this._onlineButton.textBlock.color = "black";
        this._onlineButton.isEnabled = false;
        this.addFocusButton(this._mainMenuFocus, this._onlineButton, () => {
            this._selectSound?.play();
            this._game.startOnline();
        });
        this._mainMenuButtonGrid.addControl(this._onlineButton, 0, 2);
        this._mainMenuControls.push(this._onlineButton);

        this._onlineCountLabel = new TextBlock("Label_OnlineCount", "OFFLINE");
        this._onlineCountLabel.fontSize = 10;
        this._onlineCountLabel.fontFamily = "PressStart2P";
        this._mainMenuButtonGrid.addControl(this._onlineCountLabel, 0, 4);
        this._mainMenuControls.push(this._onlineCountLabel);

        this._mainMenuNoticeLabel = new TextBlock("Label_MainMenuNotice", "");
        this._mainMenuNoticeLabel.fontSize = 10;
        this._mainMenuNoticeLabel.fontFamily = "PressStart2P";
        this._mainMenuNoticeLabel.color = "#ffd75e";
        this._mainMenuButtonGrid.addControl(this._mainMenuNoticeLabel, 0, 0);
        this._mainMenuControls.push(this._mainMenuNoticeLabel);

        this._onePlayerButton = Button.CreateImageWithCenterTextButton("Button_OnePlayer",
                                                                          "One Player",
                                                                          "./Sprites/OnePlayerButton.png");
        this._onePlayerButton.paddingTop = 0;
        this._onePlayerButton.paddingBottom = 3;
        this._onePlayerButton.textBlock.paddingLeft = "16%";
        this._onePlayerButton.textBlock.fontSize = 14;
        this._onePlayerButton.textBlock.fontFamily = "PressStart2P";
        this._onePlayerButton.color = "transparent";
        this._onePlayerButton.textBlock.color = "black";
        this.addFocusButton(this._mainMenuFocus, this._onePlayerButton, () => {
            this._selectSound?.play();
            this._game.startOnePlayer();
        });
        this._mainMenuButtonGrid.addControl(this._onePlayerButton, 1, 2);
        this._mainMenuControls.push(this._onePlayerButton);

        /* Two Players Button initialization */
        this._twoPlayerButton = Button.CreateImageWithCenterTextButton("Button_TwoPlayers",
                                                                        "Two Players",
                                                                        "./Sprites/TwoPlayerButton.png");
        this._twoPlayerButton.paddingTop = 0;
        this._twoPlayerButton.paddingBottom = 3;
        this._twoPlayerButton.textBlock.paddingLeft = "16%";
        this._twoPlayerButton.textBlock.fontSize = 14;
        this._twoPlayerButton.textBlock.fontFamily = "PressStart2P";
        this._twoPlayerButton.color = "transparent";
        this._twoPlayerButton.textBlock.color = "black";
        this.addFocusButton(this._mainMenuFocus, this._twoPlayerButton, () => {
            this._selectSound?.play();
            this._game.startTwoPlayer();
        });
        this._mainMenuButtonGrid.addControl(this._twoPlayerButton, 2, 2);
        this._mainMenuControls.push(this._twoPlayerButton);

        /* How To Play Button Initialization */
        this._howToPlayButton = Button.CreateImageWithCenterTextButton("Button_HowToPlay",
                                                                       "How To Play",
                                                                       "./Sprites/HowToPlayButton.png");
        this._howToPlayButton.paddingTop = 0;
        this._howToPlayButton.paddingBottom = 3;
        this._howToPlayButton.textBlock.paddingLeft = "16%";
        this._howToPlayButton.textBlock.fontSize = 14;
        this._howToPlayButton.textBlock.fontFamily = "PressStart2P";
        this._howToPlayButton.color = "transparent";
        this._howToPlayButton.textBlock.color = "black";
        this._howToPlayButton.onPointerClickObservable.add(() => {
            this._selectSound?.play();
            this.showHowToPlayMenu();
        });
        //this._mainMenuButtonGrid.addControl(this._howToPlayButton, 2, 2);
        this._mainMenuControls.push(this._howToPlayButton);

        this._creditsButton = Button.CreateImageWithCenterTextButton("Button_Credits",
                                                                     "Credits",
                                                                     "./Sprites/CreditsButton.png");
        this._creditsButton.paddingTop = 0;
        this._creditsButton.paddingBottom = 3;
        this._creditsButton.textBlock.paddingLeft = "16%";
        this._creditsButton.textBlock.fontSize = 14;
        this._creditsButton.textBlock.fontFamily = "PressStart2P";
        this._creditsButton.color = "transparent";
        this._creditsButton.textBlock.color = "black";
        this.addFocusButton(this._mainMenuFocus, this._creditsButton, () => {
            this._selectSound?.play();
            this.showCreditsMenu();
        });
        this._mainMenuButtonGrid.addControl(this._creditsButton, 3, 2);
        this._mainMenuControls.push(this._creditsButton);

        /* Player 1 connectivity info initialization */
        this._player1NameLabel = new TextBlock("Label_Player1Name",
                                                 "Player 1:");
        this._player1DeviceLabel = new TextBlock("Label_Player1Device",
                                                this._noDeviceConnectedText);

        this._player1NameLabel.fontSize = 16;
        this._player1NameLabel.fontFamily = "PressStart2P";
        this._mainMenuButtonGrid.addControl(this._player1NameLabel, 2, 0);
        this._mainMenuControls.push(this._player1NameLabel);

        this._player1DeviceLabel.fontSize = 10;
        this._player1DeviceLabel.fontFamily = "PressStart2P";
        this._mainMenuButtonGrid.addControl(this._player1DeviceLabel, 3, 0);
        this._mainMenuControls.push(this._player1DeviceLabel);

        /* Player 2 connectivity info initialization */
        this._player2NameLabel = new TextBlock("Label_Player2Name",
        "Player 2:");
        this._player2NameLabel.fontSize = 16;
        this._player2NameLabel.fontFamily = "PressStart2P";
        this._mainMenuButtonGrid.addControl(this._player2NameLabel, 2, 4);
        this._mainMenuControls.push(this._player2NameLabel);
        this._player2DeviceLabel = new TextBlock("Label_Player2Device",
        "<Press Button to Join!>");
        this._player2DeviceLabel.fontSize = 10;
        this._player2DeviceLabel.fontFamily = "PressStart2P";
        this._mainMenuButtonGrid.addControl(this._player2DeviceLabel, 3, 4);
        this._mainMenuControls.push(this._player2DeviceLabel);
    }

    /* Shows the main menu, keeping the focus when it is already showing; otherwise One Player is focused. */
    public showMainMenu(): void {
        const wasShowing = this._focusButtons === this._mainMenuFocus;
        const index = this._focusIndex;
        this.hideGui();
        this.showControls(this._mainMenuControls);
        this.setFocusButtons(this._mainMenuFocus, wasShowing ? index : GameUI.MAIN_MENU_DEFAULT_FOCUS);
    }

    /* One Player, below Online in the main menu's focus list. */
    private static readonly MAIN_MENU_DEFAULT_FOCUS = 1;

    /* The matchmaking server's reachability and player count: the count label reads "N ONLINE" (with the number
       searching when any are) or "OFFLINE", and Online is enabled only while the server is reachable. */
    public setOnlineAvailability(available: boolean, online: number, searching: number): void {
        this._onlineAvailable = available;
        this._onlineCountLabel.text = !available ? "OFFLINE" : searching > 0 ? `${online} ONLINE\n${searching} SEARCHING` : `${online} ONLINE`;
        this.updateOnlineButton();
        if (this._onlineControls.length && this.onlineScreenShowing && !this._onlineFailed && available) {
            this._onlineStatusLabel.text = this._onlineStatusLabel.text.split("\n")[0] + `\n\n${online} ONLINE, ${searching} SEARCHING`;
        }
    }

    /* The main menu's count text, for the debug hooks. */
    public getOnlineCountText(): string {
        return this._onlineCountLabel.text;
    }

    get onlineButtonEnabled(): boolean {
        return this._onlineButton.isEnabled;
    }

    public getMainMenuNotice(): string {
        return this._mainMenuNoticeLabel.text;
    }

    /* A line on the main menu, such as why the last online game ended; empty hides it. */
    public setMainMenuNotice(text: string): void {
        this._mainMenuNoticeLabel.text = text;
    }

    /* Online needs the server and exactly one local player: two local players play Two Players. */
    private updateOnlineButton(): void {
        this._onlineButton.isEnabled = this._onlineAvailable && this._game.players.length === 1;
        if (this._focusButtons === this._mainMenuFocus && !this._focusButtons[this._focusIndex]?.button.isEnabled) {
            this._focusIndex = GameUI.MAIN_MENU_DEFAULT_FOCUS;
            this.drawFocus();
        }
    }

    get onlineScreenShowing(): boolean {
        return this._focusButtons === this._onlineFocus;
    }

    /* Shows the online screen, searching. */
    public showOnlineScreen(): void {
        this._onlineFailed = false;
        this._mainMenuNoticeLabel.text = "";
        this.hideGui();
        this.showControls(this._onlineControls);
        this.setFocusButtons(this._onlineFocus);
        this.setOnlineStatus("searching", this._game.lobby?.online ?? 0, this._game.lobby?.searching ?? 0);
    }

    /* Shows the search's progress: "searching", "matched" or "playing". */
    public setOnlineStatus(status: string, online: number, searching: number): void {
        const line = status === "searching" ? "SEARCHING FOR AN OPPONENT..." : status === "matched" ? "OPPONENT FOUND. CONNECTING..." : "CONNECTED";
        this._onlineStatusLabel.text = status === "searching" ? `${line}\n\n${online} ONLINE, ${searching} SEARCHING` : line;
    }

    /* Shows why the search or connection failed; the button now goes back. */
    public showOnlineFailed(message: string): void {
        this._onlineFailed = true;
        this._onlineStatusLabel.text = `${message.toUpperCase()}`;
    }

    /* Leaves the online screen without showing another one; play or the main menu replaces it. */
    public hideOnlineScreen(): void {
        if (this.onlineScreenShowing) this.setFocusButtons([]);
    }

    /* Adds BUTTON to the focus list LIST: a click or a confirm press while focused runs ACTIVATE, and the pointer
       entering it focuses it. */
    private addFocusButton(list: { button: Button, activate: () => void }[], button: Button, activate: () => void): void {
        const entry = { button, activate };
        list.push(entry);
        button.thickness = 3;
        button.onPointerClickObservable.add(() => activate());
        button.onPointerEnterObservable.add(() => {
            const index = this._focusButtons.indexOf(entry);
            if (index >= 0 && button.isEnabled) {
                this._focusIndex = index;
                this.drawFocus();
            }
        });
    }

    /* Makes LIST the focusable buttons, focusing INDEX, or the next enabled button after it. */
    private setFocusButtons(list: { button: Button, activate: () => void }[], index: number = 0): void {
        if (list !== this._focusButtons) {
            this.focusSerial++;
        }
        this._focusButtons = list;
        this._focusIndex = index;
        if (list.length > 0 && !list[index]?.button.isEnabled) {
            this.moveFocus(1);
        }
        this.drawFocus();
    }

    /* Whether a screen with focusable buttons is showing. */
    get hasFocusButtons(): boolean {
        return this._focusButtons.length > 0;
    }

    /* Moves the focus STEP buttons along the list, skipping disabled ones and stopping at the ends. */
    public moveFocus(step: number): void {
        let index = this._focusIndex;
        for (let next = index + step; next >= 0 && next < this._focusButtons.length; next += step) {
            if (this._focusButtons[next].button.isEnabled) {
                index = next;
                break;
            }
        }
        this._focusIndex = index;
        this.drawFocus();
    }

    /* Runs the focused button's action when it is enabled. */
    public activateFocus(): void {
        const entry = this._focusButtons[this._focusIndex];
        if (entry && entry.button.isEnabled) {
            entry.activate();
        }
    }

    /* Leaves the credits for the main menu; returns whether the showing screen had a back. */
    public back(): boolean {
        if (this.onlineScreenShowing) {
            this._selectSound?.play();
            this._game.cancelOnline();
            return true;
        }
        if (this._focusButtons !== this._creditsFocus) {
            return false;
        }
        this._selectSound?.play();
        this.showMainMenu();
        return true;
    }

    /* The showing focus screen and its focused button's name, or null. */
    public getFocus(): { screen: string, button: string } | null {
        const entry = this._focusButtons[this._focusIndex];
        if (!entry) {
            return null;
        }
        const screen = this._focusButtons === this._mainMenuFocus ? "mainMenu" : this._focusButtons === this._onlineFocus ? "online" : "credits";
        return { screen, button: entry.button.name };
    }

    private drawFocus(): void {
        [...this._mainMenuFocus, ...this._creditsFocus, ...this._onlineFocus].forEach((entry) => {
            entry.button.color = this._focusButtons[this._focusIndex] === entry ? GameUI.FOCUS_COLOR : "transparent";
        });
    }

    public createBattleUI(): void {
        /* create lifebars */
        /* create win screen */

        this._playerHealthBarGrid = new Grid("PlayerHealthBarGrid");
        this._guiOverlayTexture.addControl(this._playerHealthBarGrid);
        this._playerHealthBarGrid.addRowDefinition(0.05);
        this._playerHealthBarGrid.addRowDefinition(0.1);
        this._playerHealthBarGrid.addRowDefinition(0.06);

        this._playerHealthBarGrid.addColumnDefinition(0.05);
        this._playerHealthBarGrid.addColumnDefinition(0.3);
        this._playerHealthBarGrid.addColumnDefinition(0.2);
        this._playerHealthBarGrid.addColumnDefinition(0.3);
        this._playerHealthBarGrid.addColumnDefinition(0.05);
        this._playerHealthBarGrid.width = "100%";
        this._playerHealthBarGrid.height = "21%";
        this._playerHealthBarGrid.top = 0;
        this._playerHealthBarGrid.verticalAlignment = Control.VERTICAL_ALIGNMENT_TOP;

        this._player1HealthNameLabel = new TextBlock("Player1HealthBarName", "Player 1");
        this._playerHealthBarGrid.addControl(this._player1HealthNameLabel, 0, 1);
        this._player1HealthNameLabel.horizontalAlignment = TextBlock.HORIZONTAL_ALIGNMENT_LEFT;
        this._player1HealthNameLabel.verticalAlignment = TextBlock.VERTICAL_ALIGNMENT_BOTTOM;
        this._player1HealthNameLabel.fontFamily = "PressStart2P";
        this._player1HealthNameLabel.fontSize = 14;

        this._player1HealthBarBorder = new Image("Player1HealthBarBorder", "./Sprites/LifeBar_Border_P1.png");
        this._player1HealthBarBorder.zIndex = 2;
        this._playerHealthBarGrid.addControl(this._player1HealthBarBorder, 1, 1);

        this._player1HealthBarBackground = new Image("Player1HealthBarBackground", "./Sprites/LifeBar_Background.png");
        this._player1HealthBarBackground.zIndex = 0;
        this._playerHealthBarGrid.addControl(this._player1HealthBarBackground, 1, 1);

        this._player1HealthBarFill = new Image("Player1HealthBarFill", "./Sprites/LifeBar_Fill_P1.png");
        this._player1HealthBarFill.zIndex = 1
        this._playerHealthBarGrid.addControl(this._player1HealthBarFill, 1, 1);


        this._player2HealthNameLabel = new TextBlock("Player2HealthBarName", "Player 2");
        this._playerHealthBarGrid.addControl(this._player2HealthNameLabel, 0, 3);
        this._player2HealthNameLabel.horizontalAlignment = TextBlock.HORIZONTAL_ALIGNMENT_RIGHT;
        this._player2HealthNameLabel.verticalAlignment = TextBlock.VERTICAL_ALIGNMENT_BOTTOM;
        this._player2HealthNameLabel.fontFamily = "PressStart2P";
        this._player2HealthNameLabel.fontSize = 14;

        this._player2HealthBarBorder = new Image("Player2HealthBarBorder", "./Sprites/LifeBar_Border_P2.png");
        this._player2HealthBarBorder.zIndex = 2;
        this._playerHealthBarGrid.addControl(this._player2HealthBarBorder, 1, 3);

        this._player2HealthBarBackground = new Image("Player2HealthBarBackground", "./Sprites/LifeBar_Background.png");
        this._player2HealthBarBackground.zIndex = 0;
        this._playerHealthBarGrid.addControl(this._player2HealthBarBackground, 1, 3);

        this._player2HealthBarFill = new Image("Player2HealthBarFill", "./Sprites/LifeBar_Fill_P2.png");
        this._player2HealthBarFill.zIndex = 1
        this._playerHealthBarGrid.addControl(this._player2HealthBarFill, 1, 3);

        /* Stocks and wins under each health bar, mirrored for player 2: pips then wins on the left, wins then pips on
           the right. Pips empty from the inner end, toward the middle of the screen. */
        [1, 3].forEach((column, player) => {
            const mirrored = player === 1;
            const row = new StackPanel("Player" + (player + 1) + "StockRow");
            row.isVertical = false;
            row.height = "100%";
            row.horizontalAlignment = player === 0 ? Control.HORIZONTAL_ALIGNMENT_LEFT : Control.HORIZONTAL_ALIGNMENT_RIGHT;
            const color = (PLAYER_COLORS[player] || PLAYER_COLORS[0]).toHexString();
            const pips: Rectangle[] = [];
            for (let stock = 0; stock < Player.STOCKS_PER_GAME; stock++) {
                const pip = new Rectangle("Player" + (player + 1) + "StockPip" + stock);
                pip.height = "14px";
                pip.thickness = 2;
                pip.color = "black";
                pip.background = color;
                if (mirrored) {
                    pip.paddingLeft = "4px";
                } else {
                    pip.paddingRight = "4px";
                }
                pip.width = "18px";
                pips.push(pip);
            }
            const score = new TextBlock("Player" + (player + 1) + "Score", "WINS 0");
            score.width = "120px";
            score.fontFamily = "PressStart2P";
            score.fontSize = 12;
            score.color = "black";
            if (mirrored) {
                score.textHorizontalAlignment = Control.HORIZONTAL_ALIGNMENT_RIGHT;
                score.paddingRight = "8px";
                row.addControl(score);
                [...pips].reverse().forEach((pip) => row.addControl(pip));
            } else {
                score.textHorizontalAlignment = Control.HORIZONTAL_ALIGNMENT_LEFT;
                score.paddingLeft = "8px";
                pips.forEach((pip) => row.addControl(pip));
                row.addControl(score);
            }
            this._playerHealthBarGrid.addControl(row, 2, column);
            this._stockPips.push(pips);
            this._scoreLabels.push(score);
            const ammoRow = new StackPanel("Player" + (player + 1) + "AmmoRow");
            ammoRow.isVertical = false;
            ammoRow.height = "100%";
            ammoRow.horizontalAlignment = mirrored ? Control.HORIZONTAL_ALIGNMENT_LEFT : Control.HORIZONTAL_ALIGNMENT_RIGHT;
            const ammoPips: Rectangle[] = [];
            for (let round = 0; round < Gunman.MAX_AMMO; round++) {
                const pip = new Rectangle("Player" + (player + 1) + "AmmoPip" + round);
                pip.height = "14px";
                pip.width = "12px";
                pip.thickness = 2;
                pip.color = "black";
                pip.background = GameUI.AMMO_LOADED;
                if (mirrored) {
                    pip.paddingLeft = "3px";
                } else {
                    pip.paddingRight = "3px";
                }
                ammoPips.push(pip);
            }
            /* Spent rounds empty from the end nearer the middle of the screen, as the stock pips do. */
            (mirrored ? [...ammoPips].reverse() : ammoPips).forEach((pip) => ammoRow.addControl(pip));
            this._playerHealthBarGrid.addControl(ammoRow, 2, column);
            this._ammoPips.push(ammoPips);
            this._battleUiControls.push(ammoRow, ...ammoPips);

            const reloadPanel = new Rectangle("Player" + (player + 1) + "ReloadPanel");
            reloadPanel.width = "150px";
            reloadPanel.height = "18px";
            reloadPanel.thickness = 2;
            reloadPanel.color = "black";
            reloadPanel.background = GameUI.AMMO_SPENT;
            reloadPanel.horizontalAlignment = ammoRow.horizontalAlignment;
            reloadPanel.isVisible = false;
            reloadPanel.clipChildren = false;
            reloadPanel.clipContent = false;
            const fill = new Rectangle("Player" + (player + 1) + "ReloadFill");
            fill.thickness = 0;
            fill.background = GameUI.AMMO_LOADED;
            fill.width = "0%";
            fill.horizontalAlignment = Control.HORIZONTAL_ALIGNMENT_LEFT;
            reloadPanel.addControl(fill);
            const word = new StackPanel("Player" + (player + 1) + "ReloadWord");
            word.isVertical = false;
            word.clipChildren = false;
            word.clipContent = false;
            const letters = "RELOADING...".split("").map((ch, i) => {
                const letter = new TextBlock("Player" + (player + 1) + "ReloadLetter" + i, ch);
                letter.width = "11px";
                letter.fontFamily = "PressStart2P";
                letter.fontSize = 9;
                letter.color = "black";
                letter.clipContent = false;
                /* Letters rest on the bottom of the bar, inside its border, and hop up from there. */
                letter.textVerticalAlignment = Control.VERTICAL_ALIGNMENT_BOTTOM;
                letter.paddingBottom = "2px";
                word.addControl(letter);
                return letter;
            });
            reloadPanel.addControl(word);
            this._playerHealthBarGrid.addControl(reloadPanel, 2, column);
            /* Three dots inside the radial meter over the player's head, hopping in the same wave as the panel's letters. */
            const meterDots = new StackPanel("Player" + (player + 1) + "MeterDots");
            meterDots.isVertical = false;
            meterDots.width = "18px";
            meterDots.height = "14px";
            meterDots.clipChildren = false;
            meterDots.isVisible = false;
            const dots = [0, 1, 2].map((i) => {
                const dot = new TextBlock("Player" + (player + 1) + "MeterDot" + i, ".");
                dot.width = "6px";
                dot.fontFamily = "PressStart2P";
                dot.fontSize = 8;
                dot.color = "white";
                dot.outlineColor = "black";
                dot.outlineWidth = 2;
                meterDots.addControl(dot);
                return dot;
            });
            this._guiOverlayTexture.addControl(meterDots);
            this._reloadPanels.push({ panel: reloadPanel, ammoRow, fill, letters, time: 0, meterDots, dots });
            this._battleUiControls.push(row, ...pips, score);
        });

        const onClick = (option: number) => this._game.selectMenuOptionByPointer(option);
        this.postGameScreen = new PostGameScreen(this._guiOverlayTexture, onClick);
        this.pauseScreen = new PauseScreen(this._guiOverlayTexture, onClick);
        this.characterSelectScreen = new CharacterSelectScreen(this._guiOverlayTexture, onClick);
        this.levelSelectScreen = new LevelSelectScreen(this._guiOverlayTexture, onClick);

        this._battleUiControls.push(this._playerHealthBarGrid,
            this._player1HealthNameLabel, this._player1HealthBarBorder, this._player1HealthBarFill, this._player1HealthBarBackground,
            this._player2HealthNameLabel, this._player2HealthBarBorder, this._player2HealthBarFill, this._player2HealthBarBackground);
    }

    public setPlayerHealthPercent(player: number, percentage: number){
        let layoutOffset = 100 - percentage * 100
        if(player === 0){
            layoutOffset = -layoutOffset;
            this._player1HealthBarFill.left = layoutOffset + "%";
        }else if(player === 1){
            this._player2HealthBarFill.left = layoutOffset + "%";
        }
    }

    public showBattleUi(): void {
        this.hideGui();
        this.showControls(this._battleUiControls);
    }

    /* While RELOADING, replaces PLAYER's ammo boxes with the reload panel, filled to FRACTION, and hops its letters
       ELAPSED seconds further along their wave; otherwise shows the boxes. Presentation only. */
    public setPlayerReload(player: number, reloading: boolean, fraction: number, elapsed: number, meter: TransformNode | null): void {
        const reload = this._reloadPanels[player];
        if (!reload) {
            return;
        }
        const battleShown = this._playerHealthBarGrid.isVisible;
        reload.panel.isVisible = battleShown && reloading;
        reload.ammoRow.isVisible = battleShown && !reloading;
        reload.meterDots.isVisible = battleShown && reloading && !!meter;
        reload.dots.forEach((dot) => { dot.isVisible = reload.meterDots.isVisible; });
        if (meter && reload.meterDots.linkedMesh !== meter) {
            reload.meterDots.linkWithMesh(meter);
        }
        if (!reloading) {
            reload.time = 0;
            return;
        }
        reload.time += elapsed;
        reload.fill.width = Math.round(Math.min(1, fraction) * 100) + "%";
        reload.letters.forEach((letter, i) => {
            letter.top = Math.round(Math.min(0, Math.sin(reload.time * 10 - i * 0.6)) * 6) + "px";
        });
        reload.dots.forEach((dot, i) => {
            dot.top = Math.round(Math.min(0, Math.sin(reload.time * 10 - i * 0.6)) * 3) + "px";
        });
    }

    /* Shows PLAYER's ammo boxes for a fighter with a gun and hides them for one without. */
    public setPlayerGun(player: number, hasGun: boolean): void {
        (this._ammoPips[player] || []).forEach((pip) => { pip.alpha = hasGun ? 1 : 0; });
    }

    /* Shows PLAYER's first AMMO boxes as loaded and the rest as spent. */
    public setPlayerAmmo(player: number, ammo: number): void {
        (this._ammoPips[player] || []).forEach((pip, round) => {
            pip.background = round < ammo ? GameUI.AMMO_LOADED : GameUI.AMMO_SPENT;
        });
    }

    /* Fills PLAYER's first STOCKS pips and empties the rest. */
    public setPlayerStocks(player: number, stocks: number): void {
        const color = (PLAYER_COLORS[player] || PLAYER_COLORS[0]).toHexString();
        (this._stockPips[player] || []).forEach((pip, stock) => {
            pip.background = stock < stocks ? color : "transparent";
        });
    }

    public setPlayerScore(player: number, score: number): void {
        if (this._scoreLabels[player]) {
            this._scoreLabels[player].text = "WINS " + score;
        }
    }

    /* Opens the pause menu over the battle HUD. */
    public showPause(session: Session, menu: PauseMenu): void {
        this.hideGui();
        this.showControls(this._battleUiControls);
        this.showControls([this.pauseScreen.panel]);
        this.pauseScreen.show(session, menu);
        this.pauseScreen.update(menu, 0);
    }

    /* Opens the post-game menu over the battle HUD, headed by RESULT. */
    public showPostGame(result: string, session: Session, menu: PostGameMenu): void {
        this.hideGui();
        this.showControls(this._battleUiControls);
        this.showControls([this.postGameScreen.panel]);
        this.postGameScreen.show(result, session, menu);
        this.postGameScreen.update(menu, 0);
    }

    /* CPU marks players whose choice the CPU makes. */
    public showCharacterSelect(menu: CharacterSelectMenu, cpu: boolean[]): void {
        this.hideGui();
        this.showControls([this.characterSelectScreen.panel]);
        this.characterSelectScreen.show(menu);
        this.characterSelectScreen.update(menu, 0, cpu);
    }

    public showLevelSelect(menu: LevelSelectMenu, pickerIsCpu: boolean): void {
        this.hideGui();
        this.showControls([this.levelSelectScreen.panel]);
        this.levelSelectScreen.show(menu, pickerIsCpu);
        this.levelSelectScreen.update(menu, 0);
    }

    private createHowToPlayMenu(): void {

    }

    private showHowToPlayMenu(): void {
        this.showControls(this._howToPlayControls);
    }

    private createCreditsMenu(): void {
        /* create background image */
        this._creditsMenuBackgroundImage = new Image("CreditsMenuBackground", "./Sprites/CreditsMenuBackground.png");
        this._guiOverlayTexture.addControl(this._creditsMenuBackgroundImage);
        this._creditsMenuBackgroundImage.zIndex = -1;

        this._creditsLabel = new TextBlock("CreditsTextLabel", [
            "Programming - Nicholas \"Drigax\" Barlow",
            "Character Design - Nicholas \"Drigax\" Barlow",
            "Environment Design - Nicholas \"Drigax\" Barlow",
            "A generally awesome person - Nicholas \"Drigax\" Barlow",
            "",
            "Title Music - \"Street Fighter\" by MelziTrap",
            "https://youtube.com/Melzi%20Trap",
            "",
            "Battle Music - \"HIDDEN\" by Natsu Fuji",
            "https://www.youtube.com/user/NatsuTheProducer",
            "",
            "Sound Effects provided graciously by https://Sonniss.com - GDC Audio Bundles",
            "Additional free Sound Effects provided by https://www.felsliyanstudios.com",
            "Other free Sound Effects provided by Music & Sounds Effect Library",
            "https://www.youtube.com/channel/UCb-iLJ2ifYw0mV8AaAa1fFA",
            "",
            "HDR images provided by graciously by Andreas Mischok via HDRIhaven.com",
            "https://hdrihaven.com/hdris/?a=Andreas%20Mischok",
            "",
            "\"PressStart2P\" font provided by Cody \"CodeMan38\" Boisclair",
            "via http://zone38.net/font/",
            "",
            "And of course powered by the amazing Babylon.js web engine!"].join("\n"));
        this._guiOverlayTexture.addControl(this._creditsLabel);
        this._creditsLabel.fontFamily = "PressStart2P";
        this._creditsLabel.fontSize = GameUI.CREDITS_FONT_SIZE;
        this._creditsLabel.textWrapping = true;
        /* The text box spans 23% to 97% of the width, clear of the Back button in the top-left 20%. */
        this._creditsLabel.top = "0%";
        this._creditsLabel.left = "10%";
        this._creditsLabel.width = "74%";
        this._creditsLabel.height = "80%";
        this._fitCreditsText();

        this._creditsBackButton = Button.CreateImageOnlyButton("CreditsBackButton", "./Sprites/BackButton.png");
        this._creditsBackButton.width = "20%";
        this._creditsBackButton.height = "35%";
        this._creditsBackButton.top = "0%";
        this._creditsBackButton.left = "0%";
        this._creditsBackButton.color = "transparent";
        this._creditsBackButton.verticalAlignment = Image.VERTICAL_ALIGNMENT_TOP;
        this._creditsBackButton.horizontalAlignment = Image.HORIZONTAL_ALIGNMENT_LEFT;
        this._guiOverlayTexture.addControl(this._creditsBackButton);
        this.addFocusButton(this._creditsFocus, this._creditsBackButton, () => {
            this._selectSound?.play();
            this.showMainMenu();
        });

        this._creditsControls.push(this._creditsMenuBackgroundImage);
        this._creditsControls.push(this._creditsLabel);
        this._creditsControls.push(this._creditsBackButton);
        this.createOnlineScreen();

    }

    private createOnlineScreen(): void {
        const background = new Image("OnlineBackground", "./Sprites/CreditsMenuBackground.png");
        background.zIndex = -1;
        this._guiOverlayTexture.addControl(background);
        this._onlineStatusLabel = new TextBlock("Label_OnlineStatus", "");
        this._onlineStatusLabel.fontSize = 14;
        this._onlineStatusLabel.fontFamily = "PressStart2P";
        this._onlineStatusLabel.color = "white";
        this._onlineStatusLabel.textWrapping = true;
        this._onlineStatusLabel.width = 0.8;
        this._guiOverlayTexture.addControl(this._onlineStatusLabel);
        const cancel = Button.CreateImageOnlyButton("OnlineCancelButton", "./Sprites/BackButton.png");
        cancel.width = "20%";
        cancel.height = "35%";
        cancel.color = "transparent";
        cancel.verticalAlignment = Image.VERTICAL_ALIGNMENT_TOP;
        cancel.horizontalAlignment = Image.HORIZONTAL_ALIGNMENT_LEFT;
        this._guiOverlayTexture.addControl(cancel);
        this.addFocusButton(this._onlineFocus, cancel, () => {
            this._selectSound?.play();
            this._game.cancelOnline();
        });
        this._onlineControls.push(background, this._onlineStatusLabel, cancel);
    }

    private showCreditsMenu(): void {
        this.hideGui();
        this.showControls(this._creditsControls);
        this.setFocusButtons(this._creditsFocus);
    }

    /* Labels each player's devices, such as "Keyboard/0 + Xbox/0" for player 1 holding both. */
    public updatePlayerDevices(inMenu: boolean){
        const groups = this._game.menuDeviceGroups();
        const label = (group: any[]) => group.map((device) => DeviceType[device.deviceType] + "/" + device.deviceSlot).join(" + ");
        if (groups.length > 0){
            this._player1DeviceLabel.text = label(groups[0]);
            if (inMenu && !this.onlineScreenShowing){
                this.showMainMenu();
            }
        }else {
            this.showStartMenu();
        }
        this._player2DeviceLabel.text = groups.length > 1 ? label(groups[1])
            : (groups[0]?.length ?? 0) > 1 ? "<Splits from Player 1>" : "<Press Button to Join!>";
        this._twoPlayerButton.isEnabled = this._game.canStartTwoPlayer();
        /* Two Players or Online may have just been disabled under the focus. */
        this.updateOnlineButton();
    }

    public createTouchJoystick(){
        this._touchJoystick = new TouchGamepad();
    }

    public removeTouchJoystick(){
        this._touchJoystick.dispose();
        this._touchJoystick = null;
    }

    public getGame(): Game {
        return this._game;
    }

    public getGuiOverlayTexture(): AdvancedDynamicTexture{
        return this._guiOverlayTexture;
    }

    get touchJoystick(): TouchGamepad{
        return this._touchJoystick;
    }

    public addCRTShaderPostProcess(): void {
        var postProcess = new PostProcess("CRTShaderPostProcess", CRT_SHADER_NAME, {
            uniforms: ["curvature", "screenResolution", "scanLineOpacity", "vignetteOpacity", "brightness", "vignetteRoundness"],
            size: 1.0,
            camera: this.getGame().mainCamera,
            shaderLanguage: this.getGame().engine.isWebGPU ? ShaderLanguage.WGSL : ShaderLanguage.GLSL
        });
        postProcess.onApply = (effect) => {
            let canvas = effect.getEngine().getRenderingCanvas()
            effect.setFloat2("curvature", this._screenCurvature.x, this._screenCurvature.y);
            effect.setFloat2("screenResolution", canvas.width/3, canvas.height/3);
            effect.setFloat2("scanLineOpacity", this._scanLineOpacity.x, this._scanLineOpacity.y);
            effect.setFloat("vignetteOpacity", this._vignetteOpacity);
            effect.setFloat("brightness", this._brightness);
            effect.setFloat("vignetteRoundness", this._vignetteRoundness)
        };
        this.setCRTShaderEffectEnabled(false);
    }

    get crtShaderEffectEnabled(): boolean {
        return this._crtShaderEnabled;
    }

    /* Flips the CRT effect, ignoring repeat calls within the debounce window so a held key toggles once. */
    public toggleCRTShaderEffect(): void {
        if (this._shaderToggleTimeout){
            return;
        }
        this._shaderToggleTimeout = true;
        let interval = setInterval(() => {
            clearInterval(interval);
            this._shaderToggleTimeout = false;
        }, this._shaderToggleTimeoutDuration);
        this.setCRTShaderEffectEnabled(!this._crtShaderEnabled);
    }

    public setCRTShaderEffectEnabled(enabled: boolean): void {
        this._crtShaderEnabled = enabled;
        if (this._crtShaderEnabled){
            this._screenCurvature.copyFrom(this._screenCurvatureOn);
            this._scanLineOpacity.copyFrom(this._scanLineOpacityOn);
            this._vignetteOpacity = this._vignetteOpacityOn;
            this._brightness = this._brightnessOn;
            this._vignetteRoundness = this._vignetteRoundnessOn;
        } else {
            this._screenCurvature.copyFrom(this._screenCurvatureOff);
            this._scanLineOpacity.copyFrom(this._scanLineOpacityOff);
            this._vignetteOpacity = this._vignetteOpacityOff;
            this._brightness = this._brightnessOff;
            this._vignetteRoundness = this._vignetteRoundnessOff;
        }
        this.onCRTShaderEffectChangedObservable.notifyObservers(this._crtShaderEnabled);
    }
}
