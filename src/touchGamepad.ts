import { Vector3 } from "@babylonjs/core/Maths"

/* On-screen gamepad for touchscreens: a 2D joystick on the left and round Light, Medium, Heavy, Jump and Dash buttons
   on the right, built as page elements inside #touchPad (styled by index.html). Each control follows its own pointer
   id with pointer capture, so several fingers press and release controls independently; a cancelled or lost pointer,
   or the page losing focus, releases its control. */
export class TouchGamepad {
    public static readonly JOYSTICK_DEAD_ZONE = 0.3;
    /* An axis reads as pressed when the stick's angle is within 60° of it, so diagonals span 30° each side of 45°. */
    public static readonly AXIS_COS = 0.5;

    public jumpInput = false;
    public dashInput = false;
    public lightAttackInput = false;
    public mediumInput = false;
    public heavyInput = false;

    private _root: HTMLElement;
    private _stickX = 0;
    private _stickY = 0;
    private _moveInput = new Vector3();
    private _releaseAll: (() => void)[] = [];
    private _onBlur = () => this.releaseAll();
    private _onVisibility = () => { if (document.hidden) this.releaseAll(); };

    /* The joystick read as 8 directions: each axis is -1, 0 or 1, with y up. */
    get moveInput(): Vector3 {
        return this._moveInput.copyFromFloats(this._stickX, this._stickY, 0);
    }

    constructor() {
        const existing = document.getElementById("touchPad");
        this._root = existing ?? document.createElement("div");
        if (!existing) {
            this._root.id = "touchPad";
            document.getElementById("renderCanvas")?.parentElement?.appendChild(this._root);
        }
        this._root.className = "touch-pad";
        this._root.innerHTML = "";
        this._root.addEventListener("contextmenu", (e) => e.preventDefault());

        this._root.appendChild(this._createJoystick());
        const buttons = document.createElement("div");
        buttons.className = "touch-buttons";
        buttons.appendChild(this._createButton("touch-medium", "M", "Medium", (down) => { this.mediumInput = down; }));
        buttons.appendChild(this._createButton("touch-light", "L", "Light", (down) => { this.lightAttackInput = down; }));
        buttons.appendChild(this._createButton("touch-heavy", "H", "Heavy", (down) => { this.heavyInput = down; }));
        buttons.appendChild(this._createButton("touch-jump", "JUMP", "Jump", (down) => { this.jumpInput = down; }));
        buttons.appendChild(this._createButton("touch-dash", "DASH", "Dash", (down) => { this.dashInput = down; }));
        this._root.appendChild(buttons);
        this._root.hidden = false;
        document.body.classList.add("touch-active");

        window.addEventListener("blur", this._onBlur);
        document.addEventListener("visibilitychange", this._onVisibility);
    }

    /* Releases every control. */
    public releaseAll(): void {
        this._releaseAll.forEach((release) => release());
    }

    public dispose(): void {
        this.releaseAll();
        window.removeEventListener("blur", this._onBlur);
        document.removeEventListener("visibilitychange", this._onVisibility);
        this._root.innerHTML = "";
        this._root.hidden = true;
        document.body.classList.remove("touch-active");
    }

    /* Calls ONDOWN and ONUP for one pointer at a time on ELEMENT; a second finger on a held control is ignored. */
    private _track(element: HTMLElement, onDown: (e: PointerEvent) => void, onMove: (e: PointerEvent) => void, onUp: () => void): void {
        let pointerId: number | null = null;
        const release = () => {
            if (pointerId === null) {
                return;
            }
            const id = pointerId;
            pointerId = null;
            if (element.hasPointerCapture?.(id)) {
                element.releasePointerCapture(id);
            }
            onUp();
        };
        element.addEventListener("pointerdown", (e) => {
            e.preventDefault();
            if (pointerId !== null) {
                return;
            }
            pointerId = e.pointerId;
            element.setPointerCapture?.(e.pointerId);
            onDown(e);
        });
        element.addEventListener("pointermove", (e) => {
            if (e.pointerId === pointerId) {
                onMove(e);
            }
        });
        const end = (e: PointerEvent) => {
            if (e.pointerId === pointerId) {
                release();
            }
        };
        element.addEventListener("pointerup", end);
        element.addEventListener("pointercancel", end);
        element.addEventListener("lostpointercapture", end);
        this._releaseAll.push(release);
    }

    private _createButton(className: string, label: string, name: string, set: (down: boolean) => void): HTMLElement {
        const button = document.createElement("div");
        button.className = "touch-button " + className;
        button.setAttribute("role", "button");
        button.setAttribute("aria-label", name);
        button.textContent = label;
        this._track(button,
            () => { set(true); button.classList.add("pressed"); },
            () => { /* A held button stays held wherever the finger moves. */ },
            () => { set(false); button.classList.remove("pressed"); });
        return button;
    }

    private _createJoystick(): HTMLElement {
        const base = document.createElement("div");
        base.className = "touch-stick";
        base.setAttribute("aria-label", "Joystick");
        const knob = document.createElement("div");
        knob.className = "touch-knob";
        base.appendChild(knob);

        const update = (e: PointerEvent) => {
            const rect = base.getBoundingClientRect();
            const radius = (rect.width - knob.offsetWidth) / 2 || 1;
            let dx = e.clientX - (rect.left + rect.width / 2);
            let dy = (rect.top + rect.height / 2) - e.clientY;
            const length = Math.hypot(dx, dy);
            if (length < radius * TouchGamepad.JOYSTICK_DEAD_ZONE) {
                this._stickX = this._stickY = 0;
            } else {
                const cos = dx / length, sin = dy / length;
                this._stickX = Math.abs(cos) >= TouchGamepad.AXIS_COS ? Math.sign(cos) : 0;
                this._stickY = Math.abs(sin) >= TouchGamepad.AXIS_COS ? Math.sign(sin) : 0;
            }
            const clamp = Math.min(1, radius / (length || 1));
            knob.style.transform = `translate(${dx * clamp}px, ${-dy * clamp}px)`;
        };
        this._track(base, (e) => { base.classList.add("pressed"); update(e); }, update, () => {
            base.classList.remove("pressed");
            knob.style.transform = "";
            this._stickX = this._stickY = 0;
        });
        return base;
    }
}
