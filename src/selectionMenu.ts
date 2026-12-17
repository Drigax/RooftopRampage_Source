/* Shared state for the session menus (character select, level select, post-game): a cursor and a selection per
   player over a list of options, and a countdown. Plain data, like Session. */

export interface MenuChoice {
    /* Index of the option the player's cursor is on. */
    hovered: number;
    /* Index of the option the player chose, or null while they are still choosing. A selection is final. */
    selected: number | null;
}

export class SelectionMenu {
    /* Seconds before players who have not chosen get their hovered option. */
    static readonly COUNTDOWN = 10;

    readonly choices: MenuChoice[] = [];
    timeLeft = SelectionMenu.COUNTDOWN;

    /* OPTION_COUNT options; STARTS gives each player's starting cursor. CHOOSERS lists the players who choose,
       or every player when omitted; the others follow the outcome without a selection of their own. */
    constructor(readonly optionCount: number, starts: number[], readonly choosers: number[] = starts.map((_, i) => i)) {
        starts.forEach((start) => this.choices.push({ hovered: start, selected: null }));
    }

    /* Options a player may hover but not select, such as a locked character. */
    isSelectable(option: number): boolean {
        return option >= 0 && option < this.optionCount;
    }

    canChoose(player: number): boolean {
        return this.choosers.indexOf(player) >= 0 && this.choices[player].selected === null;
    }

    /* Moves PLAYER's cursor STEP options along the list, stopping at the ends. */
    move(player: number, step: number): void {
        if (!this.canChoose(player)) {
            return;
        }
        const choice = this.choices[player];
        choice.hovered = Math.max(0, Math.min(this.optionCount - 1, choice.hovered + step));
    }

    /* Selects PLAYER's hovered option, or OPTION when given, if it is selectable. */
    select(player: number, option: number = this.choices[player].hovered): void {
        if (!this.canChoose(player) || !this.isSelectable(option)) {
            return;
        }
        this.choices[player].hovered = option;
        this.choices[player].selected = option;
        this.onSelected(player);
    }

    /* Hook for subclasses that react to a selection. */
    protected onSelected(player: number): void {}

    /* Counts down by ELAPSED seconds; at zero, every chooser who has not chosen gets their hovered option, or the
       first selectable option when the hovered one is not selectable. */
    tick(elapsed: number): void {
        this.timeLeft = Math.max(0, this.timeLeft - elapsed);
        if (this.timeLeft === 0) {
            this.choosers.forEach((player) => {
                if (this.choices[player].selected === null) {
                    let option = this.choices[player].hovered;
                    if (!this.isSelectable(option)) {
                        option = 0;
                        while (option < this.optionCount && !this.isSelectable(option)) {
                            option++;
                        }
                    }
                    this.select(player, option);
                }
            });
        }
    }

    allChosen(): boolean {
        return this.choosers.every((player) => this.choices[player].selected !== null);
    }
}
