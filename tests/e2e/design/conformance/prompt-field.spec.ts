import { expect, test, type Locator } from "@playwright/test";
import { openInPack } from "../pack-state";

const examples = {
  empty: "empty", one: "ready", three: "ready", answering: "answering",
  "pending-run": "waiting", "pending-text": "waiting", disabled: "disabled", start: "empty", chat: "empty", review: "empty", run: "empty", rows: "empty",
};

async function measure(field: Locator) {
  return field.evaluate((box) => {
    const part = (slot: string) => box.querySelector<HTMLElement>(`[data-slot="prompt-field-${slot}"]`);
    const text = part("text")!;
    const placeholder = part("placeholder");
    const send = part("send")!;
    const menu = part("menu");
    const rect = box.getBoundingClientRect();
    const square = send.querySelector("rect");
    const button = send.getBoundingClientRect();
    const icon = send.querySelector("svg")!;
    const probe = document.createElement("div");
    box.append(probe);
    const color = (value: string) => {
      probe.style.color = value;
      return getComputedStyle(probe).color;
    };
    const shadow = (value: string) => {
      probe.style.boxShadow = value;
      return getComputedStyle(probe).boxShadow;
    };
    const tokens = {
      ground: color("color-mix(in oklab, var(--input) 50%, transparent)"),
      raised: color("var(--surface-strong)"), muted: color("var(--surface-muted)"),
      ink: color("var(--foreground)"), grey: color("var(--muted-foreground)"),
      primary: color("var(--primary)"), onPrimary: color("var(--primary-foreground)"),
      line: color("var(--line)"), strong: color("var(--line-strong)"),
      ring: color("var(--ring)"), border: color("var(--border)"),
      small: shadow("var(--shadow-sm)"), medium: shadow("var(--shadow-md)"),
      focus: shadow("0 0 0 3px color-mix(in oklab, var(--ring) 30%, transparent)"),
    };
    probe.remove();
    const css = getComputedStyle(box);
    const type = (node: Element) => {
      const style = getComputedStyle(node);
      const bounds = node.getBoundingClientRect();
      return {
        start: bounds.left - rect.left + parseFloat(style.paddingLeft),
        end: rect.right - bounds.right + parseFloat(style.paddingRight),
        font: style.fontSize, line: style.lineHeight, top: style.paddingTop, bottom: style.paddingBottom,
        opacity: style.opacity, color: style.color,
      };
    };
    return {
      tokens, height: rect.height, corner: css.borderTopLeftRadius, gap: css.columnGap,
      edge: css.borderTopColor, shadow: css.boxShadow, ground: css.backgroundColor,
      editor: type(text), placeholder: placeholder && type(placeholder),
      button: {
        size: [button.width, button.height], right: rect.right - button.right, bottom: rect.bottom - button.bottom,
        fill: getComputedStyle(send).backgroundColor, ink: getComputedStyle(send).color,
        opacity: getComputedStyle(send).opacity, pointer: getComputedStyle(send).getPropertyValue("cursor"),
        icon: [getComputedStyle(icon).width, getComputedStyle(icon).height, getComputedStyle(icon).strokeWidth],
        // A corner of half the side or more draws a circle, as the drawing's 18px does on 28px.
        round: parseFloat(getComputedStyle(send).borderTopLeftRadius) >= button.width / 2, clip: getComputedStyle(send).backgroundClip,
        // The side of the drawn stop square, in px with two places.
        square: square && Math.round(square.getBoundingClientRect().width * 100) / 100,
      },
      menu: menu && {
        size: [menu.offsetWidth, menu.offsetHeight], bottom: rect.bottom - menu.getBoundingClientRect().bottom,
        opacity: getComputedStyle(menu).opacity, ink: getComputedStyle(menu).color,
        icon: getComputedStyle(menu.querySelector("svg")!).width,
        stroke: getComputedStyle(menu.querySelector("svg")!).strokeWidth,
        left: menu.getBoundingClientRect().left - rect.left,
        sign: menu.querySelector("svg")!.getBoundingClientRect().left - rect.left,
      },
    };
  });
}

for (const pack of ["neutral", "retro"] as const) {
  test.describe(`prompt field in ${pack}`, () => {
    openInPack(test, pack);
    const retro = pack === "retro";
    for (const mode of ["light", "dark"]) {
      for (const width of [1280, 360]) {
        test(`${mode} at ${width}px`, async ({ page }) => {
          await page.setViewportSize({ width, height: 900 });
          await page.addInitScript((theme) => localStorage.setItem("theme", theme), mode);
          await page.goto("/design-fixtures/conformance", { waitUntil: "domcontentloaded" });
          await expect(page.locator("html")).toHaveAttribute("data-theme", pack);
          await expect.poll(() => page.locator("html").getAttribute("data-mode")).toBe(mode);
          const example = (id: string) => page.locator(`[data-prompt-example="${id}"] [data-slot="prompt-field"]`);
          await expect(example("three").locator("br")).toHaveCount(2);
          await page.evaluate(() => document.fonts.ready.then(() => true));

          // One entry per line of the sentence: does it end before the button and inside the box?
          const wrapped = (field: Locator) => field.locator('[data-slot="prompt-field-placeholder"]').evaluate((node) => {
            const range = document.createRange();
            range.selectNodeContents(node);
            const field = node.closest('[data-slot="prompt-field"]')!;
            const send = field.querySelector('[data-slot="prompt-field-send"]')!.getBoundingClientRect();
            const bottom = field.getBoundingClientRect().bottom;
            return Array.from(range.getClientRects(), (line) => line.right <= send.left && line.bottom <= bottom);
          });

          for (const [id, state] of Object.entries(examples)) {
            const field = example(id);
            const send = field.locator('[data-slot="prompt-field-send"]');
            const disabled = state === "disabled";
            // Nothing can stop this answer: the grey stop sign, and only the text is dimmed.
            const waiting = state === "waiting";
            const locked = disabled || waiting || state === "answering";
            const inactive = disabled || waiting || state === "empty";
            const grey = waiting || (retro && inactive);
            const menu = id !== "run";
            const inChat = id === "chat" || id === "review";
            await expect(send).toHaveAttribute("data-state", state);
            await expect(send).toBeEnabled({ enabled: !inactive });
            await expect(field.getByRole("textbox")).toHaveAttribute("contenteditable", String(!locked));
            if (waiting) {
              await expect(send.locator("svg")).toHaveAttribute("fill", "currentColor");
              await expect(send.locator("rect")).toHaveAttribute("width", "11");
            } else if (state === "answering") {
              await expect(send.locator("svg")).toHaveAttribute("fill", "currentColor");
              await expect(send.locator("rect")).toHaveAttribute("rx", "2");
            } else {
              await expect(send.locator(".lucide-arrow-up")).toHaveCount(1);
            }

            const m = await measure(field);
            const t = m.tokens;
            // The run's own long sentence wraps in the narrow window, and the box is as high as it needs.
            const lines = id === "three" || id === "rows" ? 3 : id === "run" ? (await wrapped(field)).length : 1;
            if (id === "run") expect(lines > 1, id).toBe(width === 360);
            expect(m.height, id).toBe((retro ? 50 : 46) + (lines - 1) * (retro ? 24 : 21));
            expect(m.corner).toBe(retro ? (inChat ? "8px" : "10px") : "18px");
            expect(m.gap).toBe(retro ? "4px" : "10px");
            expect(m.edge).toBe(retro ? (inChat ? t.strong : t.line) : "rgba(0, 0, 0, 0)");
            expect(m.ground).toBe(retro ? t.raised : t.ground);
            expect(m.shadow).toBe(retro ? t.small : "none");
            const padding = retro ? "12px" : "11.5px";
            const geometry = {
              start: retro ? (menu ? 49 : 17) : (menu ? 38 : 13),
              end: retro ? 57 : 48, top: padding, bottom: padding,
              font: "14px", line: retro ? "24px" : "21px",
            };
            expect(m.editor).toEqual({ ...geometry, color: t.ink, opacity: (retro ? locked : disabled || waiting) ? "0.5" : "1" });
            if (state !== "ready" && id !== "pending-text") {
              expect(m.placeholder).toEqual({ ...geometry, color: t.grey, opacity: disabled && !retro ? "0.5" : "1" });
            }
            expect(m.button).toMatchObject({
              size: retro ? [32, 32] : [28, 28], right: retro ? 9 : 10, bottom: 9,
              fill: grey ? t.muted : t.primary, ink: grey ? t.grey : t.onPrimary,
              opacity: grey || disabled ? "0.5" : "1",
              icon: retro ? ["14px", "14px", "2.5px"] : waiting || state === "answering" ? ["16px", "16px", "1px"] : ["16px", "16px", "2px"],
              round: true, clip: "padding-box",
              // 11 of 24 of the sign: the small square of the drawing at 16px, and of the retro theme at 14px.
              square: waiting || state === "answering" ? (retro ? 6.42 : 7.33) : null,
            });
            if (!retro && inactive) expect(m.button.pointer).toBe("default");
            expect(m.menu).toEqual(menu ? {
              size: retro ? [32, 32] : [32, 28], bottom: 9, ink: t.grey,
              opacity: disabled && !retro ? "0.5" : "1", icon: retro ? "16px" : "15px", stroke: "2px",
              // The press area stands around the sign, which is 13px from the edge of the box.
              left: retro ? 9 : 4.5, sign: retro ? 17 : 13,
            } : null);
          }

          // A pasted text keeps its lines, and the box grows with them.
          const pasted = example("empty");
          await pasted.getByRole("textbox").click();
          await pasted.getByRole("textbox").evaluate((node) => {
            const data = new DataTransfer();
            data.setData("text/plain", "one\ntwo\nthree");
            node.dispatchEvent(new ClipboardEvent("paste", { clipboardData: data, bubbles: true, cancelable: true }));
          });
          await expect.poll(() => pasted.evaluate((node) => node.getBoundingClientRect().height))
            .toBe((retro ? 50 : 46) + 2 * (retro ? 24 : 21));

          // Below a review: the row of the review says what the person replies to.
          const review = page.locator("[data-prompt-review]");
          const row = review.getByRole("button", { name: "Replying to this review" });
          await expect(row).toBeVisible();
          const rowBox = (await row.boundingBox())!;
          const boxBelow = (await example("review").boundingBox())!;
          expect(rowBox.y + rowBox.height).toBeLessThan(boxBelow.y);

          // A press beside a line puts the caret at the end of that line, in a box with no caret too.
          const lines = example("three");
          await lines.scrollIntoViewIfNeeded();
          await page.evaluate(() => (document.activeElement as HTMLElement | null)?.blur());
          const linesBox = (await lines.boundingBox())!;
          await page.mouse.click(linesBox.x + linesBox.width - 2, linesBox.y + (retro ? 25 : 23));
          await page.keyboard.type("X");
          await expect.poll(() => lines.getByRole("textbox").innerText()).toBe("\u2026X\n\u2026\n\u2026");

          // A long kept text that is scrolled stays where it is, and the caret goes to the pressed line.
          const long = example("rows");
          const text = long.getByRole("textbox");
          await text.click();
          await page.keyboard.press("ControlOrMeta+a");
          await text.evaluate((node) => {
            const data = new DataTransfer();
            data.setData("text/plain", Array.from({ length: 30 }, (_, line) => `line ${line + 1}`).join("\n"));
            node.dispatchEvent(new ClipboardEvent("paste", { clipboardData: data, bubbles: true, cancelable: true }));
          });
          await long.scrollIntoViewIfNeeded();
          const pressed = await text.evaluate((node) => {
            (node as HTMLElement).blur();
            window.getSelection()!.removeAllRanges();
            node.scrollTop = node.scrollHeight;
            const style = getComputedStyle(node);
            const row = parseFloat(style.lineHeight);
            const pad = parseFloat(style.paddingTop);
            const y = node.clientHeight / 2;
            return { y: node.getBoundingClientRect().top + y, line: Math.floor((node.scrollTop + y - pad) / row) + 1, scroll: node.scrollTop };
          });
          const longBox = (await long.boundingBox())!;
          await page.mouse.click(longBox.x + longBox.width - 2, pressed.y);
          await expect(text).toBeFocused();
          expect(await text.evaluate((node) => node.scrollTop)).toBe(pressed.scroll);
          await page.keyboard.type("X");
          await expect.poll(() => text.innerText()).toContain(`line ${pressed.line}X\n`);

          // Every place inside the edge that is no button puts the caret into the text.
          for (const id of ["one", "rows", "run"]) {
            const field = example(id);
            await field.scrollIntoViewIfNeeded();
            const box = (await field.boundingBox())!;
            const send = (await field.locator('[data-slot="prompt-field-send"]').boundingBox())!;
            const plus = id === "run" ? null : await field.locator('[data-slot="prompt-field-menu"]').boundingBox();
            const sendMiddle = send.x - box.x + send.width / 2;
            const places: [string, number, number][] = [
              ["top", box.width / 2, 2], ["bottom", box.width / 2, box.height - 2],
              ["left", 2, box.height / 2], ["right", box.width - 2, box.height / 2],
              ["above send", sendMiddle, 2], ["below send", sendMiddle, box.height - 3],
              ["before send", send.x - box.x - 3, box.height / 2],
            ];
            if (plus) {
              const plusMiddle = plus.x - box.x + plus.width / 2;
              places.push(["above plus", plusMiddle, 2], ["below plus", plusMiddle, box.height - 3], ["after plus", plus.x - box.x + plus.width + 2, box.height / 2]);
            }
            for (const [name, x, y] of places) {
              await page.evaluate(() => (document.activeElement as HTMLElement | null)?.blur());
              await page.mouse.click(box.x + x, box.y + y);
              await expect(field.getByRole("textbox"), `${id}: ${name}`).toBeFocused();
            }
            if (plus) {
              // The plus keeps its own press: the text never takes the focus, not even for a moment.
              await page.evaluate(() => (document.activeElement as HTMLElement | null)?.blur());
              // An open menu hides the page from a search by role.
              const editor = field.locator('[data-slot="prompt-field-text"]');
              await editor.evaluate((node) => {
                node.addEventListener("focus", () => node.setAttribute("data-took-focus", ""), { once: true });
              });
              await field.locator('[data-slot="prompt-field-menu"]').click();
              await expect(page.getByRole("menu")).toBeVisible();
              // The left edge of the open menu is in line with the plus button.
              await expect.poll(async () => {
                const open = (await page.getByRole("menu").boundingBox())!;
                const control = (await field.locator('[data-slot="prompt-field-menu"]').boundingBox())!;
                return Math.abs(open.x - control.x);
              }, { message: `${id}: menu` }).toBeLessThan(1);
              await expect(editor, `${id}: plus`).not.toBeFocused();
              await page.keyboard.press("Escape");
              await expect(page.getByRole("menu")).toHaveCount(0);
              await expect(editor, `${id}: plus`).not.toHaveAttribute("data-took-focus");
            }
          }

          // A press on a button never gives the focus to the text, also where the button is disabled:
          // a disabled button lets the press through to what lies below it.
          for (const id of ["empty", "one", "chat", "run", "answering", "pending-run", "pending-text", "disabled"]) {
            const field = example(id);
            await field.scrollIntoViewIfNeeded();
            const editor = field.locator('[data-slot="prompt-field-text"]');
            const press = async (name: string, x: number, y: number) => {
              await editor.evaluate((node) => {
                (document.activeElement as HTMLElement | null)?.blur();
                node.removeAttribute("data-took-focus");
                node.addEventListener("focus", () => node.setAttribute("data-took-focus", ""), { once: true });
              });
              await page.mouse.move(x, y);
              await page.mouse.down();
              await expect(editor, `${id}: ${name}`).not.toHaveAttribute("data-took-focus");
              await expect(editor, `${id}: ${name}`).not.toBeFocused();
            };
            for (const slot of ["send", "menu"]) {
              const control = field.locator(`[data-slot="prompt-field-${slot}"]`);
              if (await control.count() === 0) continue;
              const box = (await control.boundingBox())!;
              for (const [name, x, y] of [["centre", box.width / 2, box.height / 2], ["corner", 1, 1]] as const) {
                await press(`${slot} ${name}`, box.x + x, box.y + y);
                // The whole click counts: Send and Stop act on the release.
                await control.evaluate((node) => {
                  node.removeAttribute("data-clicked");
                  node.addEventListener("click", () => node.setAttribute("data-clicked", ""), { once: true });
                });
                await page.mouse.up();
                // The corner lies outside the round button, so only the centre clicks it.
                if (slot === "send" && name === "centre" && await control.isEnabled()) await expect(control, `${id}: ${name}`).toHaveAttribute("data-clicked");
                // A handler may also move the focus one frame later.
                await page.evaluate(() => new Promise((done) => requestAnimationFrame(() => requestAnimationFrame(done))));
                await expect(editor, `${id}: ${slot} ${name}`).not.toHaveAttribute("data-took-focus");
                if (slot === "menu" && await control.isEnabled()) {
                  await expect(page.getByRole("menu")).toBeVisible();
                  const upload = page.getByRole("menuitem", { name: "Upload files" });
                  if (name === "centre" && await upload.getAttribute("aria-disabled") === "true") {
                    const row = (await upload.boundingBox())!;
                    await press("upload", row.x + row.width / 2, row.y + row.height / 2);
                    await page.mouse.up();
                  }
                  await page.keyboard.press("Escape");
                  await expect(page.getByRole("menu")).toHaveCount(0);
                  await expect(editor, `${id}: ${slot} ${name}`).not.toHaveAttribute("data-took-focus");
                }
              }
            }
          }

          const one = example("one");
          await one.locator('[data-slot="prompt-field-send"]').focus();
          if (!retro) await expect(one).toHaveCSS("box-shadow", "none");
          const editor = one.getByRole("textbox");
          await editor.fill("…\n".repeat(16));
          await expect(editor).toHaveCSS("height", "240px");
          await expect(editor).toHaveCSS("overflow-y", "auto");

          // A narrow field must grow with a wrapped placeholder.
          const start = example("start");
          await start.evaluate((node) => { node.style.width = "190px"; });
          for (const id of width === 360 ? ["start", "run"] : ["start"]) {
            const lines = await wrapped(example(id));
            expect(lines.length, id).toBeGreaterThan(1);
            expect(lines.every(Boolean), id).toBe(true);
          }
          expect((await measure(start)).height).toBeGreaterThan(retro ? 50 : 46);

          for (const id of ["start", "chat", "review", "run"]) {
            const field = example(id);
            const { tokens } = await measure(field);
            if (id !== "run") {
              const plus = field.locator('[data-slot="prompt-field-menu"]');
              await plus.focus();
              if (!retro) await expect(field).toHaveCSS("box-shadow", "none");
              await page.keyboard.press("Tab");
            } else {
              await field.getByRole("textbox").focus();
            }
            await expect(field.getByRole("textbox")).toBeFocused();
            await expect(field).toHaveCSS("border-top-color", retro ? tokens.border : tokens.ring);
            const shadow = () => measure(field).then((m) => m.shadow);
            if (retro) await expect.poll(shadow).toBe(tokens.medium);
            else await expect.poll(shadow).toContain(tokens.focus);
          }
        });
      }
    }
  });
}
