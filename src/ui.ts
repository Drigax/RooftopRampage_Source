import { Game } from "./game"
import { Player } from "./player"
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
import { VirtualJoystick, Observable } from "@babylonjs/core/Misc"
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
    private _touchJoystick : TouchScreenGamepad;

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

        this.loadSounds();
        this.createStartMenu();
        this.createMainMenu();
        this.createBattleUI();
        this.createCreditsMenu();
        this.createHowToPlayMenu();
        this.hideGui();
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
        if (this._touchJoystick){
            this.showControls(this._touchJoystick.controls)
        }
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


        this._onePlayerButton = Button.CreateImageWithCenterTextButton("Button_OnePlayer",
                                                                          "One Player",
                                                                          "./Sprites/OnePlayerButton.png");
        this._onePlayerButton.paddingTop = 0;
        this._onePlayerButton.paddingBottom = 3;
        this._onePlayerButton.textBlock.paddingLeft = "5%";
        this._onePlayerButton.textBlock.fontSize = 14;
        this._onePlayerButton.textBlock.fontFamily = "PressStart2P";
        this._onePlayerButton.color = "transparent";
        this._onePlayerButton.textBlock.color = "black";
        this.addFocusButton(this._mainMenuFocus, this._onePlayerButton, () => {
            this._selectSound?.play();
            this._game.startOnePlayer();
        });
        this._mainMenuButtonGrid.addControl(this._onePlayerButton, 0, 2);
        this._mainMenuControls.push(this._onePlayerButton);

        /* Two Players Button initialization */
        this._twoPlayerButton = Button.CreateImageWithCenterTextButton("Button_TwoPlayers",
                                                                        "Two Players",
                                                                        "./Sprites/TwoPlayerButton.png");
        this._twoPlayerButton.paddingTop = 0;
        this._twoPlayerButton.paddingBottom = 3;
        this._twoPlayerButton.textBlock.fontSize = 14;
        this._twoPlayerButton.textBlock.fontFamily = "PressStart2P";
        this._twoPlayerButton.color = "transparent";
        this._twoPlayerButton.textBlock.color = "black";
        this.addFocusButton(this._mainMenuFocus, this._twoPlayerButton, () => {
            this._selectSound?.play();
            this._game.startTwoPlayer();
        });
        this._mainMenuButtonGrid.addControl(this._twoPlayerButton, 1, 2);
        this._mainMenuControls.push(this._twoPlayerButton);

        /* How To Play Button Initialization */
        this._howToPlayButton = Button.CreateImageWithCenterTextButton("Button_HowToPlay",
                                                                       "How To Play",
                                                                       "./Sprites/HowToPlayButton.png");
        this._howToPlayButton.paddingTop = 0;
        this._howToPlayButton.paddingBottom = 3;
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

    public showMainMenu(): void {
        const wasShowing = this._focusButtons === this._mainMenuFocus;
        const index = this._focusIndex;
        this.hideGui();
        this.showControls(this._mainMenuControls);
        this.setFocusButtons(this._mainMenuFocus, wasShowing ? index : 0);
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
        return { screen: this._focusButtons === this._mainMenuFocus ? "mainMenu" : "credits", button: entry.button.name };
    }

    private drawFocus(): void {
        [...this._mainMenuFocus, ...this._creditsFocus].forEach((entry) => {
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
            for (let round = 0; round < Player.MAX_AMMO; round++) {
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

        this._creditsLabel = new TextBlock("CreditsTextLabel",
        "Programming - Nicholas \"Drigax\" Barlow \r\n\
         Character Design - Nicholas \"Drigax\" Barlow\r\n\
         Environment Design - Nicholas \"Drigax\" Barlow\r\n\
         A generally awesome person - Nicholas \"Drigax\" Barlow\r\n\r\n\
         Title Music - \"Street Fighter\" by MelziTrap\r\n\
                https://youtube.com/Melzi%20Trap\r\n\r\n\
         Battle Music - \"HIDDEN\" by Natsu Fuji\r\n\
                https://www.youtube.com/user/NatsuTheProducer\r\n\r\n\
         Sound Effects provided graciously by https://Sonniss.com - GDC Audio Bundles\r\n\
         Additional free Sound Effects provided by https://www.felsliyanstudios.com\r\n\
         Other free Sound Effects provided by Music & Sounds Effect Library\r\n\
                https://www.youtube.com/channel/UCb-iLJ2ifYw0mV8AaAa1fFA\r\n\r\n\
         HDR images provided by graciously by Andreas Mischok via HDRIhaven.com \r\n\
                https://hdrihaven.com/hdris/?a=Andreas%20Mischok\r\n\r\n\
         \"PressStart2P\" font provided by Cody \"CodeMan38\" Boisclair\r\n\
                via http://zone38.net/font/\r\n\r\n\
         And of course powered by the amazing Babylon.js web engine!");
        this._guiOverlayTexture.addControl(this._creditsLabel);
        this._creditsLabel.fontFamily = "PressStart2P";
        this._creditsLabel.fontSize = 12;
        this._creditsLabel.top = "0%";
        this._creditsLabel.left = "0%";
        this._creditsLabel.width = "80%";
        this._creditsLabel.height = "80%";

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

    }

    private showCreditsMenu(): void {
        this.hideGui();
        this.showControls(this._creditsControls);
        this.setFocusButtons(this._creditsFocus);
    }

    public updatePlayerDevices(inMenu: boolean){
        if (this._game.players.length > 0){
            let player1Device = this._game.devices[0];
            this._player1DeviceLabel.text = DeviceType[player1Device.deviceType] + "/" + player1Device.deviceSlot;
            if (inMenu){
                this.showMainMenu();
            }
        }else {
            this.showStartMenu();
        }
        if (this._game.players.length > 1){
            let player2Device = this._game.devices[1];
            this._player2DeviceLabel.text = DeviceType[player2Device.deviceType] + "/" + player2Device.deviceSlot;
            this._twoPlayerButton.isEnabled = true;
        } else{
            this._twoPlayerButton.isEnabled = false;
        }
        /* Two Players may have just been disabled under the focus. */
        if (this._focusButtons === this._mainMenuFocus && !this._focusButtons[this._focusIndex].button.isEnabled) {
            this._focusIndex = 0;
            this.drawFocus();
        }
    }

    public createTouchJoystick(){
        this._touchJoystick = new TouchScreenGamepad(this._game.gameScene, this);
    }

    public removeTouchJoystick(){
        this._touchJoystick.controls.forEach((control) => {
            control.dispose();
        });
        this._touchJoystick = null;
    }

    public getGame(): Game {
        return this._game;
    }

    public getGuiOverlayTexture(): AdvancedDynamicTexture{
        return this._guiOverlayTexture;
    }

    get touchJoystick(): TouchScreenGamepad{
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

class TouchScreenGamepad {
    public controls: Control[] = [];

    private _upButton: Button;
    private _downButton: Button;
    private _leftButton: Button;
    private _rightButton: Button;

    private _jumpButton: Button;
    private _lightAttackButton: Button;
    private _heavyAttackButton: Button;
    private _dashButton: Button;
    private _switchGunButton: Button;
    private _virtualJoystickRawInput: Vector3 = new Vector3();
    private _moveInput: Vector3 = new Vector3();
    private _joystickPuckIsDown: boolean;

    get moveInput(): Vector3 {
        return this._moveInput.copyFromFloats((this.leftInput? -1 : 0) + (this.rightInput ? 1 : 0),
                                              (this.upInput? 1 : 0) + (this.downInput ? -1 : 0),
                                              0);
    }

    public upInput: boolean;
    public downInput: boolean;
    public leftInput: boolean;
    public rightInput: boolean;
    public jumpInput: boolean;
    public lightAttackInput: boolean;
    public dashInput: boolean;
    public heavyInput: boolean;
    public mediumInput: boolean;

    constructor(scene: Scene, gameUI: GameUI){
        /* create virtual buttons */
        this._upButton = Button.CreateImageWithCenterTextButton("VirtualJoystickUpButton", "", "./Sprites/UpButton.png");
        this._upButton.top = "30%";
        this._upButton.left = "-30%";
        this._upButton.width = "5.625%";
        this._upButton.height = "10%";
        this._upButton.color = "transparent";
        this._upButton.onPointerDownObservable.add(() => {
            this.upInput = true;
            this.downInput = false;
        });
        this._upButton.onPointerUpObservable.add(() => {
            this.upInput = false;
        });
        /* create virtual buttons */
        this._downButton = Button.CreateImageWithCenterTextButton("VirtualJoystickDownButton", "", "./Sprites/DownButton.png");
        this._downButton.top = "45%";
        this._downButton.left = "-30%";
        this._downButton.width = "5.625%";
        this._downButton.height = "10%";
        this._downButton.color = "transparent";
        this._downButton.onPointerDownObservable.add(() => {
            this.downInput = true;
            this.upInput = false;
        });
        this._downButton.onPointerUpObservable.add(() => {
            this.downInput = false;
        });
        /* create virtual buttons */
        this._leftButton = Button.CreateImageWithCenterTextButton("VirtualJoystickLeftButton", "", "./Sprites/LeftButton.png");
        this._leftButton.top = "37.5%";
        this._leftButton.left = "-35%";
        this._leftButton.width = "8.4375%";
        this._leftButton.height = "15%";
        this._leftButton.color = "transparent";
        this._leftButton.onPointerDownObservable.add(() => {
            this.leftInput = true;
            this.rightInput = false;
        });
        this._leftButton.onPointerUpObservable.add(() => {
            this.leftInput = false;
        });
        /* create virtual buttons */
        this._rightButton = Button.CreateImageWithCenterTextButton("VirtualJoystickRightButton", "", "./Sprites/RightButton.png");
        this._rightButton.top = "37.5%";
        this._rightButton.left = "-25%";
        this._rightButton.width = "8.4375%";
        this._rightButton.height = "15%";
        this._rightButton.color = "transparent";
        this._rightButton.onPointerDownObservable.add(() => {
            this.rightInput = true;
            this.leftInput = false;
        });
        this._rightButton.onPointerUpObservable.add(() => {
            this.rightInput = false;
        });

        /* attack buttons */
        /* create virtual buttons */
        this._jumpButton = Button.CreateImageWithCenterTextButton("VirtualJoystickJumpButton", "", "./Sprites/JumpButton.png");
        this._jumpButton.top = "45%";
        this._jumpButton.left = "25%";
        this._jumpButton.width = "8.4375%";
        this._jumpButton.height = "15%";
        this._jumpButton.color = "transparent";
        this._jumpButton.onPointerDownObservable.add(() => {
            this.jumpInput = true;
        });
        this._jumpButton.onPointerUpObservable.add(() => {
            this.jumpInput = false;
        });

        this._lightAttackButton = Button.CreateImageWithCenterTextButton("VirtualJoystickLightAttackButton", "", "./Sprites/LightAttackButton.png");
        this._lightAttackButton.top = "30%";
        this._lightAttackButton.left = "25%";
        this._lightAttackButton.width = "8.4375%";
        this._lightAttackButton.height = "15%";
        this._lightAttackButton.color = "transparent";
        this._lightAttackButton.onPointerDownObservable.add(() => {
            this.lightAttackInput = true;
        });
        this._lightAttackButton.onPointerUpObservable.add(() => {
            this.lightAttackInput = false;
        });

        this._heavyAttackButton = Button.CreateImageWithCenterTextButton("VirtualJoystickHeavyAttackButton", "", "./Sprites/HeavyAttackButton.png");
        this._heavyAttackButton.top = "30%";
        this._heavyAttackButton.left = "35%";
        this._heavyAttackButton.width = "8.4375%";
        this._heavyAttackButton.height = "15%";
        this._heavyAttackButton.color = "transparent";
        this._heavyAttackButton.onPointerDownObservable.add(() => {
            this.mediumInput = true;
        });
        this._heavyAttackButton.onPointerUpObservable.add(() => {
            this.mediumInput = false;
        });

        this._dashButton = Button.CreateImageWithCenterTextButton("VirtualJoystickDashButton", "", "./Sprites/DashButton.png");
        this._dashButton.top = "45%";
        this._dashButton.left = "35%";
        this._dashButton.width = "8.4375%";
        this._dashButton.height = "15%";
        this._dashButton.color = "transparent";
        this._dashButton.onPointerDownObservable.add(() => {
            this.dashInput = true;
        });
        this._dashButton.onPointerUpObservable.add(() => {
            this.dashInput = false;
        });

        this._switchGunButton = Button.CreateImageWithCenterTextButton("VirtualJoystickSwitchGunButton", "", "./Sprites/SwitchGunButton.png");
        this._switchGunButton.top = "37.5%";
        this._switchGunButton.left = "45%";
        this._switchGunButton.width = "8.4375%";
        this._switchGunButton.height = "15%";
        this._switchGunButton.color = "transparent";
        this._switchGunButton.onPointerDownObservable.add(() => {
            this.heavyInput = true;
        });
        this._switchGunButton.onPointerUpObservable.add(() => {
            this.heavyInput = false;
        });

        gameUI.getGuiOverlayTexture().addControl(this._upButton);
        gameUI.getGuiOverlayTexture().addControl(this._downButton);
        gameUI.getGuiOverlayTexture().addControl(this._leftButton);
        gameUI.getGuiOverlayTexture().addControl(this._rightButton);
        gameUI.getGuiOverlayTexture().addControl(this._jumpButton);
        gameUI.getGuiOverlayTexture().addControl(this._lightAttackButton);
        gameUI.getGuiOverlayTexture().addControl(this._heavyAttackButton);
        gameUI.getGuiOverlayTexture().addControl(this._dashButton);
        gameUI.getGuiOverlayTexture().addControl(this._switchGunButton);
        this.controls.push(this._jumpButton);
        this.controls.push(this._lightAttackButton);
        this.controls.push(this._heavyAttackButton);
        this.controls.push(this._dashButton);
        this.controls.push(this._switchGunButton);
        this.controls.push(this._upButton);
        this.controls.push(this._downButton);
        this.controls.push(this._leftButton);
        this.controls.push(this._rightButton);
    }
}