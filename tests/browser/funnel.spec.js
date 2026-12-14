import { expect, test } from "@playwright/test";

const badPageText = /NaN|Infinity|undefined/;
const forbiddenText = /\b(?:pricing engine|returned lender option|request preview|autoplay|realtime|voice controls)\b/i;

const returnedOptions = [
  withBorrowerQuote({
    optionId: "qa-low-rate",
    program: "Conventional 30 Year Fixed",
    rate: 6.25,
    price: 0.875,
    paymentPI: 2633,
    estimatedCashToClose: 31000,
  }),
  withBorrowerQuote({
    optionId: "qa-par",
    program: "Conventional 30 Year Fixed",
    rate: 6.5,
    price: 0,
    paymentPI: 2731,
    estimatedCashToClose: 27500,
  }),
  withBorrowerQuote({
    optionId: "qa-credit",
    program: "Conventional 30 Year Fixed",
    rate: 6.75,
    price: -0.625,
    paymentPI: 2832,
    estimatedCashToClose: 24000,
  }),
];

function withBorrowerQuote(option, closingCostStatus = "complete") {
  const loanAmount = 427500;
  const price = Number(option.price || 0);
  const pointsPercent = price > 0 ? price : 0;
  const lenderCreditPercent = price < 0 ? Math.abs(price) : 0;
  const pointsDollars = Math.round(loanAmount * (pointsPercent / 100));
  const lenderCreditDollars = Math.round(loanAmount * (lenderCreditPercent / 100));
  const estimatedBaseClosingCosts = closingCostStatus === "estimate_unavailable" ? null : 6200;

  return {
    ...option,
    borrowerQuote: {
      pricingOption: {
        optionId: option.optionId,
        rate: option.rate,
        principalAndInterest: option.paymentPI,
        pointsPercent,
        pointsDollars,
        lenderCreditPercent,
        lenderCreditDollars,
      },
      closingCostEstimate: {
        status: closingCostStatus,
        feeScheduleVersion: closingCostStatus === "estimate_unavailable" ? null : "qa-fees-v1",
        asOf: "2026-08-31T12:00:00.000Z",
        fees: [],
        estimatedBaseClosingCosts,
        includedCategories: closingCostStatus === "estimate_unavailable" ? [] : ["lender", "title", "recording"],
        excludedItems: ["down payment", "prepaid interest", "property taxes", "homeowners insurance"],
        reasons: closingCostStatus === "estimate_unavailable" ? ["missing_fee_schedule"] : [],
      },
      estimatedClosingCharges:
        estimatedBaseClosingCosts == null
          ? null
          : estimatedBaseClosingCosts + pointsDollars - lenderCreditDollars,
    },
  };
}

function quoteBodyFor(payload, mode) {
  if (mode === "empty" || (mode === "empty-fha" && payload.loanTypePreference === "fha")) {
    return { status: "qa-local", options: [], message: "No mocked options" };
  }
  if (mode === "empty-with-callback") {
    return {
      status: "paused",
      options: [],
      message: "Due to current market conditions, online pricing is temporarily unavailable. Please leave your information and one of our mortgage advisors will contact you.",
      leadCaptureEnabled: true,
      callbackEnabled: true,
    };
  }
  if (mode === "unavailable-estimate") {
    return {
      status: "qa-local",
      pricingAsOf: "2026-08-31T12:00:00.000Z",
      options: returnedOptions.map((option) => withBorrowerQuote(option, "estimate_unavailable")),
    };
  }

  return {
    status: "qa-local",
    pricingAsOf: "2026-08-31T12:00:00.000Z",
    options: payload.loanTypePreference === "fha"
      ? [
          withBorrowerQuote({
            optionId: "qa-fha-par",
            program: "FHA 30 Year Fixed",
            rate: 6.125,
            price: 0,
            paymentPI: 2582,
            estimatedCashToClose: 28500,
          }),
        ]
      : returnedOptions,
  };
}

async function installNetworkBoundary(page, options = {}) {
  const capturedPayloads = [];
  const blockedHosts = [];
  const sallyRequests = [];
  const voiceRequests = [];
  const mode = options.mode || "success";

  await page.route("**/*", async (route) => {
    const url = new URL(route.request().url());

    if (url.hostname === "127.0.0.1" && url.pathname === "/__qa-pricing/pricing/quote") {
      const payload = route.request().method() === "POST" ? route.request().postDataJSON() : {};
      if (mode === "error" || (mode === "error-fha" && payload.loanTypePreference === "fha")) {
        await route.fulfill({
          status: 503,
          contentType: "application/json",
          body: JSON.stringify({ error: "QA pricing failure" }),
        });
        return;
      }

      capturedPayloads.push(payload);
      await route.fulfill({
        status: 200,
        contentType: "application/json",
        body: JSON.stringify(quoteBodyFor(payload, mode)),
      });
      return;
    }

    if (url.hostname === "127.0.0.1" && url.pathname === "/__qa-sally") {
      const payload = route.request().method() === "POST" ? route.request().postDataJSON() : {};
      sallyRequests.push(payload);
      const text = String(payload.userMessage || "").toLowerCase();
      await route.fulfill({
        status: 200,
        contentType: "application/json",
        body: JSON.stringify({
          replyText: text.includes("api update")
            ? "I added the API-provided detail."
            : "I can help compare principal-and-interest payment, upfront cost, and lender credit using the scenario on this page.",
          scenarioUpdates: text.includes("api update")
            ? { propertyType: "single_family", unsupportedField: "blocked", creditScore: "740" }
            : {},
          nextQuestion: "",
          needsPricingRefresh: false,
        }),
      });
      return;
    }

    if (url.hostname === "127.0.0.1" && url.pathname === "/__qa-sally-voice") {
      const payload = route.request().method() === "POST" ? route.request().postDataJSON() : {};
      voiceRequests.push(payload);
      await route.fulfill({
        status: 200,
        contentType: "audio/mpeg",
        body: "qa-audio",
      });
      return;
    }

    if (url.hostname === "127.0.0.1" || url.hostname === "localhost") {
      await route.continue();
      return;
    }

    blockedHosts.push(url.hostname);
    await route.abort("blockedbyclient");
  });

  return { blockedHosts, capturedPayloads, sallyRequests, voiceRequests };
}

async function openApp(page, options = {}) {
  await page.addInitScript(() => window.localStorage.clear());
  if (options.reducedMotion) {
    await page.addInitScript(() => {
      window.matchMedia = (query) => ({
        matches: query.includes("prefers-reduced-motion"),
        media: query,
        addEventListener() {},
        removeEventListener() {},
        addListener() {},
        removeListener() {},
        dispatchEvent: () => false,
      });
    });
  }
  if (options.disableSpeech) {
    await page.addInitScript(() => {
      Object.defineProperty(window, "SpeechRecognition", { configurable: true, value: undefined });
      Object.defineProperty(window, "webkitSpeechRecognition", { configurable: true, value: undefined });
    });
  }
  if (options.mockSpeech) {
    await page.addInitScript(() => {
      window.__qaRecognitionInstances = [];
      window.__qaStoppedTracks = 0;
      window.__qaSpoken = [];
      window.__qaSpeechCancelCount = 0;

      class QaRecognition {
        constructor() {
          this.interimResults = false;
          this.lang = "en-US";
          this.onresult = null;
          this.onerror = null;
          this.onend = null;
          window.__qaRecognitionInstances.push(this);
        }

        start() {
          window.__qaActiveRecognition = this;
        }

        stop() {
          window.__qaRecognitionStopped = true;
        }

        emitTranscript(transcript) {
          this.onresult?.({
            results: [{ 0: { transcript }, length: 1 }],
          });
        }
      }

      Object.defineProperty(window, "SpeechRecognition", { configurable: true, value: QaRecognition });
      Object.defineProperty(window, "webkitSpeechRecognition", { configurable: true, value: QaRecognition });
      Object.defineProperty(window.navigator, "mediaDevices", {
        configurable: true,
        value: {
          getUserMedia: async () => ({
            getTracks: () => [
              {
                stop() {
                  window.__qaStoppedTracks += 1;
                },
              },
            ],
          }),
        },
      });
      window.URL.createObjectURL = () => "blob:qa-sally-voice";
      window.URL.revokeObjectURL = () => {};
      window.Audio = class {
        constructor() {
          this.events = {};
          this.preload = "";
          this.currentTime = 0;
        }

        addEventListener(name, handler) {
          this.events[name] = handler;
        }

        removeEventListener(name) {
          delete this.events[name];
        }

        pause() {}

        load() {}

        removeAttribute() {}

        play() {
          window.__qaSpoken.push(this.src || "voice-service-audio");
          window.setTimeout(() => this.events.ended?.(), 0);
          return Promise.resolve();
        }
      };
      window.AudioContext = class {
        constructor() {
          this.destination = {};
        }

        createMediaStreamSource() {
          return { connect() {} };
        }

        createAnalyser() {
          return {
            frequencyBinCount: 32,
            fftSize: 64,
            getByteTimeDomainData(values) {
              const amplitude = window.__qaAmplitude || 12;
              for (let index = 0; index < values.length; index += 1) {
                values[index] = 128 + Math.round(Math.sin(index * 0.9) * amplitude);
              }
            },
          };
        }

        close() {
          window.__qaAudioContextClosed = true;
        }
      };
      window.webkitAudioContext = window.AudioContext;
      Object.defineProperty(window, "SpeechSynthesisUtterance", { configurable: true, value: undefined });
      Object.defineProperty(window, "speechSynthesis", { configurable: true, value: undefined });
    });
  }
  if (options.trackAudio) {
    await page.addInitScript(() => {
      window.__qaAudioTicks = 0;
      window.AudioContext = class {
        constructor() {
          window.__qaAudioTicks += 1;
          this.currentTime = 0;
          this.destination = {};
        }

        createOscillator() {
          return {
            connect() {},
            start() {},
            stop() {
              this.onended?.();
            },
            frequency: { value: 0 },
            onended: null,
          };
        }

        createGain() {
          return {
            connect() {},
            gain: {
              setValueAtTime() {},
              exponentialRampToValueAtTime() {},
            },
          };
        }

        close() {}
      };
      window.webkitAudioContext = window.AudioContext;
    });
  }
  const boundary = await installNetworkBoundary(page, options);
  await page.goto("/");
  await expect(page.getByTestId("app-shell")).toBeVisible();
  return boundary;
}

async function fillPurchaseProperty(page) {
  await page.getByRole("button", { name: "Purchase" }).click();
  await page.getByTestId("home-price").fill("450000");
  await page.getByTestId("down-payment").fill("22500");
  await page.getByTestId("zip-code").fill("92660");
  await page.getByTestId("property-type").selectOption("single_family");
}

async function fillBorrowerBasics(page) {
  await page.getByRole("button", { name: "Continue" }).click();
  await page.getByTestId("credit-score").fill("750");
  await page.getByTestId("occupancy").selectOption("primary");
  await page.getByTestId("first-time-homebuyer").selectOption("no");
  await page.getByTestId("annual-income").fill("145000");
}

async function submitPurchase(page) {
  await fillPurchaseProperty(page);
  await fillBorrowerBasics(page);
  await page.getByTestId("submit-scenario").click();
  await expect(page.getByTestId("results-screen")).toBeVisible();
}

async function submitPurchaseWithoutResults(page) {
  await fillPurchaseProperty(page);
  await fillBorrowerBasics(page);
  await page.getByTestId("submit-scenario").click();
}

async function fillCashOutRefinance(page) {
  await page.getByRole("button", { name: "Refinance" }).click();
  await page.getByTestId("property-value").fill("650000");
  await page.getByTestId("current-balance").fill("400000");
  await page.getByTestId("refinance-goal").selectOption("cash_out");
  await page.getByTestId("current-rate").fill("7.125");
  await page.getByTestId("cash-out-amount").fill("50000");
  await page.getByTestId("zip-code").fill("92660");
  await page.getByTestId("property-type").selectOption("single_family");
  await page.getByRole("button", { name: "Continue" }).click();
  await page.getByTestId("credit-score").fill("780");
  await page.getByTestId("occupancy").selectOption("primary");
  await page.getByTestId("annual-income").fill("180000");
}

async function expectCleanPage(page) {
  await expect(page.getByTestId("app-shell")).not.toContainText(badPageText);
  await expect(page.getByTestId("header-composer")).not.toContainText(forbiddenText);
  await expect(page.getByTestId("sally-card")).not.toContainText(forbiddenText);
}

test("revised funnel opens with compact brand, one-line Sally composer, and purpose step", async ({ page }) => {
  await openApp(page, { disableSpeech: true });

  await expect(page.locator(".simple-brand-title", { hasText: "CHOOSE MY RATE" })).toBeVisible();
  await expect(page.getByText("Powered by Home Lenders of America")).toBeVisible();
  await expect(page.getByRole("heading", { name: "Choose your mortgage rate." })).toBeVisible();
  await expect(page.getByText("See the rate, payment, and upfront cost--then choose what works for you.")).toBeVisible();
  await expect(page.getByPlaceholder("Ask Sally about your mortgage")).toBeVisible();
  await expect(page.getByRole("button", { name: "Dictate a question" })).toBeDisabled();
  await expect(page.getByRole("button", { name: "Send to Sally" }).locator("svg")).toHaveCount(1);
  await expect(page.getByRole("button", { name: "Send to Sally" })).toHaveText("");
  await expect(page.getByTestId("progress-indicator")).toHaveText("1 of 3");
  await expect(page.getByTestId("purpose-step")).toBeVisible();
  await expect(page.getByTestId("comparison-trigger")).toHaveCount(0);
  await expectCleanPage(page);
});

test("purchase path progresses through property questions and borrower basics", async ({ page }) => {
  await openApp(page);

  await page.getByRole("button", { name: "Purchase" }).click();
  await expect(page.getByTestId("progress-indicator")).toHaveText("2 of 3");
  await expect(page.getByTestId("purchase-property-step")).toBeVisible();
  await expect(page.getByTestId("home-price")).toBeVisible();

  await page.getByRole("button", { name: "Continue" }).click();
  await expect(page.getByTestId("progress-indicator")).toHaveText("3 of 3");
  await expect(page.getByTestId("borrower-basics-step")).toBeVisible();
  await expect(page.getByTestId("submit-scenario")).toHaveText("Show My Live Rates");
});

test("purchase submission preserves the live pricing request contract", async ({ page }) => {
  const { capturedPayloads, blockedHosts } = await openApp(page);

  await submitPurchase(page);

  expect(capturedPayloads).toHaveLength(1);
  expect(capturedPayloads[0]).toMatchObject({
    purchasePrice: 450000,
    loanAmount: 427500,
    creditScore: 750,
    loanPurpose: "purchase",
    loanTypePreference: "conventional",
    propertyType: "single_family",
    occupancy: "primary",
    zipCode: "92660",
  });
  expect(capturedPayloads[0]).not.toHaveProperty("annualIncome");
  expect(blockedHosts).toEqual([]);
});

test("rate dial changes only among real options and updates tradeoff values", async ({ page }) => {
  await openApp(page);
  await submitPurchase(page);

  await expect(page.getByTestId("compact-scenario-summary")).toContainText("Purchase · $450,000 home · 5% down · ZIP 92660");
  await expect(page.getByTestId("selected-rate")).toHaveText("6.500%");
  await expect(page.getByTestId("selected-payment")).toHaveText("$2,731/mo P&I");
  await expect(page.getByTestId("rate-tradeoff")).toContainText("Principal & interest");
  await expect(page.getByTestId("rate-tradeoff").locator("> div")).toHaveCount(3);
  await expect(page.getByTestId("selected-adjustment")).toHaveText("No discount points or lender credit");
  await expect(page.getByTestId("estimated-closing-costs")).toHaveText("$6,200");
  await expect(page.getByTestId("app-shell")).not.toContainText("Estimated closing charges");
  await expect(page.locator(".simple-cost-equation:visible")).toHaveCount(0);
  await expect(page.getByTestId("closing-cost-status")).toHaveText("Estimated using the current fee schedule.");
  await expect(page.getByTestId("app-shell")).not.toContainText("qa-fees-v1");
  await expect(page.getByTestId("app-shell")).not.toContainText(/Cash to Close|Estimated cash to close/i);

  await page.getByRole("button", { name: "Next rate" }).click();
  await expect(page.getByTestId("selected-rate")).toHaveText("6.750%");
  await expect(page.getByTestId("selected-payment")).toHaveText("$2,832/mo P&I");
  await expect(page.getByTestId("selected-adjustment")).toHaveText("−$2,672 Lender credit (0.625%)");
  await expect(page.getByTestId("estimated-closing-costs")).toHaveText("$3,528");
  await expect(page.getByTestId("selected-adjustment")).toHaveClass(/credit/);

  await page.getByRole("button", { name: "Lowest rate" }).click();
  await expect(page.getByTestId("selected-rate")).toHaveText("6.250%");
  await expect(page.getByTestId("selected-adjustment")).toHaveText("+$3,741 Discount points (0.875%)");
  await expect(page.getByTestId("estimated-closing-costs")).toHaveText("$9,941");
  await expect(page.getByTestId("selected-adjustment")).toHaveClass(/points/);

  await page.getByTestId("rate-wheel").press("ArrowRight");
  await expect(page.getByTestId("selected-rate")).toHaveText("6.500%");
});

test("closing-cost breakdown reveals base costs and rate adjustment equation only on demand", async ({ page }) => {
  await openApp(page);
  await submitPurchase(page);

  await expect(page.locator(".simple-cost-equation:visible")).toHaveCount(0);

  await page.getByRole("button", { name: "Lowest rate" }).click();
  await page.getByText("View closing-cost breakdown").click();
  await expect(page.getByTestId("closing-cost-equation")).toContainText("Base closing costs");
  await expect(page.getByTestId("closing-cost-equation")).toContainText("$6,200");
  await expect(page.getByTestId("closing-cost-equation")).toContainText("+");
  await expect(page.getByTestId("closing-cost-equation")).toContainText("Discount points");
  await expect(page.getByTestId("closing-cost-equation")).toContainText("$3,741");
  await expect(page.getByTestId("closing-cost-equation")).toContainText("Estimated closing costs after rate adjustment");
  await expect(page.getByTestId("closing-cost-equation")).toContainText("$9,941");

  await page.getByText("View closing-cost breakdown").click();
  await page.getByRole("button", { name: "Most credit" }).click();
  await page.getByText("View closing-cost breakdown").click();
  await expect(page.getByTestId("closing-cost-equation")).toContainText("−");
  await expect(page.getByTestId("closing-cost-equation")).toContainText("Lender credit");
  await expect(page.getByTestId("closing-cost-equation")).toContainText("$2,672");
  await expect(page.getByTestId("closing-cost-equation")).toContainText("$3,528");
});

test("rate dial sound and speaker controls only react to real selection changes", async ({ page }) => {
  await openApp(page, { trackAudio: true });
  await submitPurchase(page);

  await expect(page.getByRole("button", { name: "Turn sound off" })).toBeVisible();
  expect(await page.evaluate(() => window.__qaAudioTicks)).toBe(0);

  await page.getByRole("button", { name: "Closest to par" }).click();
  expect(await page.evaluate(() => window.__qaAudioTicks)).toBe(0);

  await page.getByRole("button", { name: "Next rate" }).click();
  expect(await page.evaluate(() => window.__qaAudioTicks)).toBe(1);

  await page.getByRole("button", { name: "Turn sound off" }).click();
  await page.getByRole("button", { name: "Previous rate" }).click();
  expect(await page.evaluate(() => window.__qaAudioTicks)).toBe(1);
});

test("application CTA and optional comparison stay below selected rate information", async ({ page }) => {
  const { capturedPayloads } = await openApp(page);

  await submitPurchase(page);
  await page.getByTestId("application-cta").click();
  await expect(page.getByTestId("handoff-message")).toContainText("not configured yet");
  const handoff = await page.evaluate(() => JSON.parse(window.sessionStorage.getItem("chooseMyRate.applicationHandoff.v1")));
  expect(handoff).toMatchObject({
    selectedOptionId: "qa-par",
    selectedRate: 6.5,
    closingCostEstimateVersion: "qa-fees-v1",
    estimatedClosingCharges: 6200,
    disclosureVersionAccepted: "closing-cost-prelim-v1",
  });
  await page.getByTestId("comparison-trigger").click();
  await expect(page.getByTestId("comparison-fha")).toContainText("6.125%");
  await expect(page.getByTestId("comparison-conventional")).toContainText("$2,731/mo principal and interest");
  expect(capturedPayloads.map((payload) => payload.loanTypePreference)).toEqual(["conventional", "fha", "conventional"]);
});

for (const [mode, message] of [
  ["empty-fha", "No live rate returned for this scenario."],
  ["error-fha", "We couldn’t check rates for this program. Try again."],
]) {
  test(`comparison keeps the valid conventional quote when FHA is unavailable (${mode})`, async ({ page }) => {
    await openApp(page, { mode });
    await submitPurchase(page);
    await page.getByTestId("comparison-trigger").click();

    const fha = page.getByTestId("comparison-fha");
    await expect(fha).toContainText(message);
    await expect(fha).not.toContainText(/%|\/mo/);
    await expect(page.getByTestId("comparison-conventional")).toContainText("6.500%");

    await page.getByRole("button", { name: "Edit details" }).click();
    await page.getByTestId("submit-scenario").click();
    await expect(page.getByTestId("results-screen")).toBeVisible();
    await expect(page.getByTestId("comparison-result")).toHaveCount(0);
  });
}

test("microphone dictation shows waveform and finish/cancel never submits audio", async ({ page }) => {
  const { capturedPayloads } = await openApp(page, { mockSpeech: true });

  await page.getByRole("button", { name: "Dictate a question" }).click();
  await expect(page.getByTestId("dictation-state")).toContainText("Listening");
  await expect(page.getByTestId("dictation-waveform").locator("span")).toHaveCount(36);
  const waveformMetrics = await page.evaluate(() => {
    const composer = document.querySelector("[data-testid='sally-composer']").getBoundingClientRect();
    const waveform = document.querySelector("[data-testid='dictation-waveform']").getBoundingClientRect();
    const bars = [...document.querySelectorAll("[data-testid='dictation-waveform'] span")].map((bar) => bar.getBoundingClientRect().height);
    return {
      composerWidth: composer.width,
      waveformWidth: waveform.width,
      uniqueHeights: new Set(bars.map((height) => Math.round(height))).size,
    };
  });
  expect(waveformMetrics.waveformWidth).toBeGreaterThan(waveformMetrics.composerWidth * 0.55);
  expect(waveformMetrics.uniqueHeights).toBeGreaterThan(8);
  await page.evaluate(() => window.__qaActiveRecognition.emitTranscript("What happens if I choose points?"));
  await page.getByRole("button", { name: "Finish" }).click();

  await expect(page.getByLabel("Ask Sally")).toHaveValue("What happens if I choose points?");
  await expect(page.getByTestId("sally-thread")).toHaveCount(0);
  expect(await page.evaluate(() => window.__qaStoppedTracks)).toBe(1);
  expect(await page.evaluate(() => window.__qaAudioContextClosed)).toBe(true);
  expect(capturedPayloads).toEqual([]);
  expect(await page.evaluate(() => Object.keys(window.localStorage).concat(Object.keys(window.sessionStorage)).filter((key) => /audio|microphone|dictation/i.test(key)))).toEqual([]);

  await page.getByRole("button", { name: "Dictate a question" }).click();
  await page.evaluate(() => window.__qaActiveRecognition.emitTranscript("Discard this"));
  await page.getByRole("button", { name: "Cancel" }).click();
  await expect(page.getByLabel("Ask Sally")).toHaveValue("What happens if I choose points?");
});

test("listening waveform reacts to mocked analyser amplitude", async ({ page }) => {
  await openApp(page, { mockSpeech: true });

  await page.evaluate(() => {
    window.__qaAmplitude = 4;
  });
  await page.getByRole("button", { name: "Dictate a question" }).click();
  await expect(page.getByTestId("dictation-waveform").locator("span")).toHaveCount(36);
  const lowHeights = await page.evaluate(() => [...document.querySelectorAll("[data-testid='dictation-waveform'] span")].map((bar) => Math.round(bar.getBoundingClientRect().height)));
  await page.evaluate(() => {
    window.__qaAmplitude = 28;
  });
  await page.waitForTimeout(120);
  const highHeights = await page.evaluate(() => [...document.querySelectorAll("[data-testid='dictation-waveform'] span")].map((bar) => Math.round(bar.getBoundingClientRect().height)));
  expect(Math.max(...highHeights)).toBeGreaterThan(Math.max(...lowHeights));
});

test("reduced-motion listening state remains usable", async ({ page }) => {
  await openApp(page, { mockSpeech: true, reducedMotion: true });

  await page.getByRole("button", { name: "Dictate a question" }).click();
  await expect(page.getByTestId("dictation-waveform").locator("span")).toHaveCount(36);
  await expect(page.getByRole("button", { name: "Cancel dictation" })).toBeVisible();
  await expect(page.getByRole("button", { name: "Finish dictation" })).toBeVisible();
});

test("unsupported speech recognition keeps typed Sally entry available", async ({ page }) => {
  await openApp(page, { disableSpeech: true });

  await expect(page.getByRole("button", { name: "Dictate a question" })).toBeDisabled();
  await expect(page.getByTestId("dictation-message")).toContainText("Speech recognition is not available");
  await page.getByLabel("Ask Sally").fill("Can I still type?");
  await page.getByRole("button", { name: "Send to Sally" }).click();
  await expect(page.getByTestId("sally-thread")).toContainText("Can I still type?");
  await expect(page.getByTestId("sally-thread")).toContainText("I can help compare");
});

test("Sally playback is written first, user-initiated, and one response at a time", async ({ page }) => {
  const { voiceRequests } = await openApp(page, { mockSpeech: true });

  await page.getByLabel("Ask Sally").fill("What should I compare?");
  await page.getByRole("button", { name: "Send to Sally" }).click();
  await expect(page.getByTestId("sally-thread")).toContainText("I can help compare");
  expect(await page.evaluate(() => window.__qaSpoken)).toEqual([]);

  await page.getByRole("button", { name: "Listen to Sally's response" }).click();
  await expect.poll(() => voiceRequests.length).toBe(1);
  expect(voiceRequests[0]).toMatchObject({
    voiceId: "Joanna",
    outputFormat: "mp3",
  });
  expect(await page.evaluate(() => window.__qaSpoken.length)).toBe(1);

  await page.getByLabel("Ask Sally").fill("Explain lender credits");
  await page.getByRole("button", { name: "Send to Sally" }).click();
  const listenButtons = page.getByRole("button", { name: "Listen to Sally's response" });
  await expect(listenButtons).toHaveCount(2);
  await listenButtons.nth(1).click();
  await expect.poll(() => voiceRequests.length).toBe(2);
  expect(await page.evaluate(() => window.__qaSpoken.length)).toBe(2);
  await expect(page.locator("body")).not.toContainText("SpeechSynthesisUtterance");
});

test("Sally conversation viewport scrolls internally without growing the page", async ({ page }) => {
  await openApp(page, { mockSpeech: true });

  for (let index = 0; index < 3; index += 1) {
    await page.getByLabel("Ask Sally").fill(`Question ${index}`);
    await page.getByRole("button", { name: "Send to Sally" }).click();
  }
  await page.evaluate(() => {
    window.__qaInitialPageHeight = document.documentElement.scrollHeight;
  });

  for (let index = 3; index < 10; index += 1) {
    await page.getByLabel("Ask Sally").fill(`Question ${index}`);
    await page.getByRole("button", { name: "Send to Sally" }).click();
  }

  const metrics = await page.evaluate(() => {
    const thread = document.querySelector("[data-testid='sally-thread']");
    return {
      clientHeight: thread.clientHeight,
      scrollHeight: thread.scrollHeight,
      overflow: thread.dataset.overflow,
      scrollbarColor: getComputedStyle(thread).scrollbarColor,
      pageGrowth: document.documentElement.scrollHeight - window.__qaInitialPageHeight,
    };
  });
  expect(metrics.clientHeight).toBeLessThanOrEqual(220);
  expect(metrics.scrollHeight).toBeGreaterThan(metrics.clientHeight);
  expect(metrics.overflow).toBe("true");
  expect(metrics.scrollbarColor).not.toBe("rgba(0, 0, 0, 0) rgba(0, 0, 0, 0)");
  expect(metrics.pageGrowth).toBeLessThan(40);

  await page.evaluate(() => {
    const thread = document.querySelector("[data-testid='sally-thread']");
    thread.scrollTop = 0;
  });
  const before = await page.evaluate(() => document.querySelector("[data-testid='sally-thread']").scrollTop);
  await page.getByLabel("Ask Sally").fill("Do not force scroll");
  await page.getByRole("button", { name: "Send to Sally" }).click();
  const after = await page.evaluate(() => document.querySelector("[data-testid='sally-thread']").scrollTop);
  expect(after).toBe(before);
});

test("mobile listening waveform spans composer without overflow", async ({ page }) => {
  await page.setViewportSize({ width: 390, height: 844 });
  await openApp(page, { mockSpeech: true });

  await page.getByRole("button", { name: "Dictate a question" }).click();
  await expect(page.getByTestId("dictation-waveform").locator("span")).toHaveCount(36);
  const metrics = await page.evaluate(() => {
    const composer = document.querySelector("[data-testid='sally-composer']").getBoundingClientRect();
    const waveform = document.querySelector("[data-testid='dictation-waveform']").getBoundingClientRect();
    return {
      clientWidth: document.documentElement.clientWidth,
      scrollWidth: document.documentElement.scrollWidth,
      composerWidth: composer.width,
      waveformWidth: waveform.width,
    };
  });
  expect(metrics.scrollWidth).toBeLessThanOrEqual(metrics.clientWidth);
  expect(metrics.waveformWidth).toBeGreaterThan(metrics.composerWidth * 0.42);
});

test("Sally purchase and refinance intents advance the funnel without requesting pricing", async ({ page }) => {
  const { capturedPayloads } = await openApp(page, { mockSpeech: true });

  await page.getByLabel("Ask Sally").fill("I want to purchase a house");
  await page.getByRole("button", { name: "Send to Sally" }).click();
  await expect(page.getByTestId("purchase-property-step")).toBeVisible();
  await expect(page.getByTestId("sally-thread")).toContainText("What ZIP code is the home in?");
  await expect(page.getByTestId("zip-code")).toBeFocused();
  expect(capturedPayloads).toEqual([]);

  await page.getByLabel("Ask Sally").fill("Help me refinance");
  await page.getByRole("button", { name: "Send to Sally" }).click();
  await expect(page.getByTestId("refinance-property-step")).toBeVisible();
  await expect(page.getByTestId("sally-thread")).toContainText("What ZIP code is the property in?");
  expect(capturedPayloads).toEqual([]);
});

test("Sally extracts a combined purchase scenario before asking the next question", async ({ page }) => {
  const { capturedPayloads } = await openApp(page, { mockSpeech: true });
  const combined =
    "I want to buy a $500,000 single family house in 30004. It's going to be my primary residence. My credit is around 740 and I'm putting 5 percent down. I'm a first-time homebuyer. I make about $9,000 a month.";

  await page.getByLabel("Ask Sally").fill(combined);
  await page.getByRole("button", { name: "Send to Sally" }).click();

  await expect(page.getByTestId("borrower-basics-step")).toBeVisible();
  await expect(page.getByTestId("sally-thread")).not.toContainText("What ZIP code");
  await expect(page.getByTestId("credit-score")).toHaveValue("740");
  await expect(page.getByTestId("occupancy")).toHaveValue("primary");
  await expect(page.getByTestId("first-time-homebuyer")).toHaveValue("yes");
  await expect(page.getByTestId("annual-income")).toHaveValue("108000");

  await page.getByRole("button", { name: "Back" }).click();
  await expect(page.getByTestId("home-price")).toHaveValue("500000");
  await expect(page.getByTestId("down-payment-mode")).toHaveValue("percent");
  await expect(page.getByTestId("down-payment")).toHaveValue("5");
  await expect(page.getByTestId("zip-code")).toHaveValue("30004");
  await expect(page.getByTestId("property-type")).toHaveValue("single_family");

  await page.getByRole("button", { name: "Continue" }).click();
  await page.getByTestId("submit-scenario").click();
  await expect(page.getByTestId("results-screen")).toBeVisible();
  expect(capturedPayloads[0]).toMatchObject({
    purchasePrice: 500000,
    loanAmount: 475000,
    downPayment: 25000,
    ltv: 95,
    creditScore: 740,
    zipCode: "30004",
    occupancy: "primary",
    propertyType: "single_family",
  });
});

test("dictated transcript preserves the complete text and reaches the same Sally pipeline after Send", async ({ page }) => {
  const { capturedPayloads } = await openApp(page, { mockSpeech: true });
  const combined =
    "I want to buy a $500,000 single family house in 30004. It's going to be my primary residence. My credit is around 740 and I'm putting 5 percent down. I'm a first-time homebuyer. I make about $9,000 a month.";

  await page.getByRole("button", { name: "Dictate a question" }).click();
  await page.evaluate((text) => window.__qaActiveRecognition.emitTranscript(text), combined);
  await page.getByRole("button", { name: "Finish" }).click();
  await expect(page.getByLabel("Ask Sally")).toHaveValue(combined);
  await page.getByRole("button", { name: "Send to Sally" }).click();

  await expect(page.getByTestId("borrower-basics-step")).toBeVisible();
  await expect(page.getByTestId("credit-score")).toHaveValue("740");
  await expect(page.getByTestId("annual-income")).toHaveValue("108000");

  await page.getByTestId("submit-scenario").click();
  await expect(page.getByTestId("results-screen")).toBeVisible();
  expect(capturedPayloads[0]).toMatchObject({
    purchasePrice: 500000,
    loanAmount: 475000,
    downPayment: 25000,
    creditScore: 740,
  });
});

test("Sally API scenario updates are allowlisted before mutating the active scenario", async ({ page }) => {
  const { sallyRequests } = await openApp(page, { mockSpeech: true });

  await page.getByLabel("Ask Sally").fill("api update");
  await page.getByRole("button", { name: "Send to Sally" }).click();

  await expect(page.getByTestId("purchase-property-step")).toBeVisible();
  await expect(page.getByTestId("property-type")).toHaveValue("single_family");
  await page.getByRole("button", { name: "Continue" }).click();
  await expect(page.getByTestId("credit-score")).toHaveValue("740");
  expect(sallyRequests).toHaveLength(1);
  expect(sallyRequests[0].currentScenario).toHaveProperty("pricingPayload");
  await expect(page.locator("body")).not.toContainText("unsupportedField");
});

test("ambiguous Sally chat does not mutate the borrower path", async ({ page }) => {
  await openApp(page);

  await page.getByLabel("Ask Sally").fill("Maybe later");
  await page.getByRole("button", { name: "Send to Sally" }).click();
  await expect(page.getByTestId("purpose-step")).toBeVisible();
  await expect(page.getByTestId("purchase-property-step")).toHaveCount(0);
  await expect(page.getByTestId("refinance-property-step")).toHaveCount(0);
});

test("cash-out refinance captures requested cash out and maps payload", async ({ page }) => {
  const { capturedPayloads } = await openApp(page);

  await fillCashOutRefinance(page);
  await page.getByTestId("submit-scenario").click();
  await expect(page.getByTestId("results-screen")).toBeVisible();
  await expect(page.getByTestId("comparison-trigger")).toHaveCount(0);

  expect(capturedPayloads).toHaveLength(1);
  expect(capturedPayloads[0]).toMatchObject({
    purchasePrice: 650000,
    loanAmount: 450000,
    creditScore: 780,
    loanPurpose: "cash_out",
    zipCode: "92660",
  });
});

test("validation and provider error states do not invent rates", async ({ page }) => {
  const { capturedPayloads } = await openApp(page);

  await page.getByRole("button", { name: "Continue" }).click();
  await page.getByRole("button", { name: "Continue" }).click();
  await page.getByTestId("submit-scenario").click();
  await expect(page.getByTestId("validation-message")).toContainText("Home price is required");
  expect(capturedPayloads).toEqual([]);

  const errorPage = await page.context().newPage();
  await openApp(errorPage, { mode: "error" });
  await fillPurchaseProperty(errorPage);
  await fillBorrowerBasics(errorPage);
  await errorPage.getByTestId("submit-scenario").click();
  await expect(errorPage.getByTestId("pricing-error")).toContainText("No rates are shown");
  await expect(errorPage.getByTestId("results-screen")).toHaveCount(0);
});

test("advisor follow-up is shown when the pricing engine signals leadCaptureEnabled/callbackEnabled", async ({ page }) => {
  await openApp(page, { mode: "empty-with-callback" });
  await submitPurchaseWithoutResults(page);
  await expect(page.getByTestId("empty-results")).toBeVisible();
  await expect(page.getByTestId("advisor-follow-up-available")).toBeVisible();
});

test("advisor follow-up does not appear when the pricing engine does not signal it", async ({ page }) => {
  await openApp(page, { mode: "empty" });
  await submitPurchaseWithoutResults(page);
  await expect(page.getByTestId("empty-results")).toBeVisible();
  await expect(page.getByTestId("advisor-follow-up-available")).toHaveCount(0);
});

test("Sally remains compact and text-first with scenario context", async ({ page }) => {
  await openApp(page);
  await fillPurchaseProperty(page);

  await page.getByLabel("Ask Sally").fill("What should I compare?");
  await page.getByRole("button", { name: "Send to Sally" }).click();

  await expect(page.getByTestId("sally-thread")).toContainText("principal-and-interest payment");
  await expect(page.getByTestId("purchase-property-step")).toBeVisible();
  await expect(page.getByTestId("home-price")).toHaveValue("450000");
  await expect(page.getByTestId("sally-card")).not.toContainText(/spoken|autoplay|realtime|voice controls/i);
});

test("disclosures are compact and expandable", async ({ page }) => {
  await openApp(page);

  await expect(page.getByTestId("disclosure")).toContainText("Important rate information");
  await page.getByText("Important rate information").click();
  await expect(page.getByTestId("disclosure")).toContainText("not a loan approval");
  await expect(page.getByTestId("disclosure")).toContainText("taxes, homeowners insurance, mortgage insurance, HOA dues");
  await expect(page.getByTestId("disclosure")).toContainText("not a formal Loan Estimate");
});

test("estimate-unavailable state stays controlled without invented closing costs", async ({ page }) => {
  await openApp(page, { mode: "unavailable-estimate" });
  await submitPurchase(page);

  await expect(page.getByTestId("estimated-closing-costs")).toHaveText("Unavailable");
  await expect(page.getByTestId("rate-tradeoff").locator("> div")).toHaveCount(3);
  await expect(page.getByTestId("app-shell")).not.toContainText("Estimated closing charges");
  await expect(page.getByTestId("closing-cost-status")).toContainText("unavailable until an approved HLOA fee schedule is connected");
});

test("mobile layout keeps one question group and no horizontal overflow", async ({ page }) => {
  await page.setViewportSize({ width: 390, height: 844 });
  await openApp(page);

  await expect(page.getByTestId("purpose-step")).toBeVisible();
  await expect(page.getByTestId("home-price")).toHaveCount(0);
  const activeColor = await page.evaluate(() => getComputedStyle(document.querySelector(".simple-purpose-grid button.active")).backgroundColor);
  await page.getByRole("button", { name: "Purchase" }).click();
  await expect(page.getByTestId("purchase-property-step")).toBeVisible();
  await expect(page.getByTestId("borrower-basics-step")).toHaveCount(0);

  const metrics = await page.evaluate(() => ({
    clientWidth: document.documentElement.clientWidth,
    scrollWidth: document.documentElement.scrollWidth,
    brand: getComputedStyle(document.querySelector(".simple-brand-title")).color,
  }));

  expect(metrics.scrollWidth).toBeLessThanOrEqual(metrics.clientWidth);
  expect(metrics.brand).toBe("rgb(244, 197, 66)");
  expect(activeColor).toBe("rgb(193, 18, 31)");
});

test("QA blocks browser requests to non-localhost endpoints", async ({ page }) => {
  const { blockedHosts } = await openApp(page);

  await page.evaluate(() => fetch("https://example.com/blocked-by-qa").catch(() => null));

  expect(blockedHosts).toEqual(["example.com"]);
});
