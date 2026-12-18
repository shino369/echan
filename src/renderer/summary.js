import {
  HARNESS_NAMES,
  SUMMARY_MODELS,
  validDshProfile,
  validSummaryModel,
} from '../shared/summary.js';

/** @typedef {ReturnType<typeof import('../main/summary.js').readSummary>} Settings */
const api = /** @type {{summarySettings:{
  read():Promise<{settings:Settings,error?:string}>,
  save(draft:Settings):Promise<string|null>
}}} */ (/** @type {unknown} */ (window)).summarySettings;

/** @template {keyof HTMLElementTagNameMap} K @param {K} tag @param {ParentNode} [root] */
function find(tag, root = document) {
  return /** @type {HTMLElementTagNameMap[K]} */ (root.querySelector(tag));
}
/** @param {string} id */
function byId(id) {
  return /** @type {HTMLElement} */ (document.getElementById(id));
}
const writer = find('select');
const save = /** @type {HTMLButtonElement} */ (document.querySelector('[type=submit]'));
const cancel = byId('cancel');
const notice = byId('notice');
const error = byId('error');
cancel.onclick = () => window.close();
document.addEventListener('keydown', (event) => {
  if (event.key === 'Escape') window.close();
});

/** @param {string} message */
function showError(message) {
  error.textContent = message;
  error.hidden = false;
  error.scrollIntoView({ block: 'nearest' });
}

/** @param {Settings} settings @param {string} source */
function service(settings, source) {
  const { harness, model, profile } = settings.routes[source];
  if (settings.customCommand && !harness && !model && !profile) return 'custom';
  return harness || source;
}

/** @param {Settings} initial */
function edit(initial) {
  const draft = structuredClone(initial);
  const models = { ...SUMMARY_MODELS, agy: initial.agyModel, dsh: 'Reply model' };
  writer.value = initial.writer;

  function refresh() {
    const agent = writer.value === 'agent';
    draft.writer = writer.value;
    find('fieldset').disabled = !agent;
    byId('mode-info').textContent = agent
      ? initial.customCommand
        ? 'Automatic uses your custom command unless you enter a model or profile.'
        : 'Automatic uses the same harness. Leave the model blank to use its default.'
      : (writer.value === 'local'
          ? 'Uses your configured llama-server.'
          : 'Uses Antigravity with ' + models.agy + '.') +
        ' Saved per-harness settings stay unchanged.';
    const redirect =
      writer.value === 'agy' ||
      (agent &&
        (initial.writer !== 'agent' ||
          Object.entries(draft.routes).some(
            ([source, r]) =>
              (r.harness && r.harness !== source) ||
              r.profile ||
              initial.routes[source].profile ||
              service(initial, source) !== service(draft, source)
          )));
    notice.classList.toggle('warning', Boolean(redirect || initial.disabled));
    notice.textContent =
      [
        initial.disabled ? 'Summaries are disabled while tts.style is null in config.json.' : '',
        redirect ? 'Reply text may go to another service and incur charges.' : '',
      ]
        .filter(Boolean)
        .join(' ') || 'Applies to new replies';
    save.disabled =
      initial.writer === draft.writer &&
      (!agent || JSON.stringify(initial.routes) === JSON.stringify(draft.routes));
  }

  for (const [source, label] of Object.entries(HARNESS_NAMES)) {
    const row = /** @type {HTMLElement} */ (
      find('template').content.firstElementChild?.cloneNode(true)
    );
    const route = draft.routes[source];
    const destination = find('select', row);
    const [model, profile] = row.querySelectorAll('input');
    const profileLabel = find('label', row);
    const reset = find('button', row);
    find('strong', row).textContent = label;
    destination.setAttribute('aria-label', label + ' destination');
    model.setAttribute('aria-label', label + ' model');
    profile.id = source + '-profile';
    profileLabel.htmlFor = profile.id;
    profile.setAttribute('aria-label', label + ' profile');
    profile.placeholder = source === 'dsh' ? 'Reply profile' : 'headless';
    reset.setAttribute('aria-label', 'Reset ' + label);
    for (const [id, name] of Object.entries(HARNESS_NAMES)) {
      if (id !== 'dscc' || source === 'dscc') destination.add(new Option(name, id));
    }
    destination.value = route.harness;
    model.value = route.model;
    profile.value = route.profile;
    function render() {
      const target = /** @type {keyof typeof models} */ (route.harness || source);
      profile.hidden = profileLabel.hidden = target !== 'dsh';
      profile.disabled = profile.hidden;
      const automatic = !route.harness && !route.profile && !route.model;
      reset.disabled = automatic;
      model.placeholder =
        automatic && initial.customCommand
          ? 'Custom command'
          : target === 'dsh' && (source !== 'dsh' || route.profile)
            ? source === 'dsh'
              ? 'Reply or profile default'
              : 'Profile default'
            : models[target];
      model.setCustomValidity(
        route.model && !validSummaryModel(target, route.model)
          ? 'Enter a model ID accepted by ' +
              HARNESS_NAMES[target] +
              ', or clear the field to use its default.'
          : ''
      );
      profile.setCustomValidity(
        route.profile && !validDshProfile(route.profile)
          ? 'Enter a DSH profile name without a path.'
          : ''
      );
      refresh();
    }
    // Only user input may change a draft. Unused fields in a hand-written
    // route must survive saving another row.
    function update() {
      route.harness = destination.value;
      route.model = model.value.trim();
      route.profile = (route.harness || source) === 'dsh' ? profile.value.trim() : '';
      render();
    }
    destination.onchange = () => {
      model.value = profile.value = '';
      update();
    };
    model.oninput = profile.oninput = update;
    reset.onclick = () => {
      destination.value = model.value = profile.value = '';
      update();
      destination.focus();
    };
    byId('rows').append(row);
    render();
  }
  writer.onchange = refresh;
  byId('settings').hidden = false;
  find('form').onsubmit = async (event) => {
    event.preventDefault();
    save.disabled = true;
    try {
      const message = await api.save(
        draft.writer === 'agent' ? draft : { ...initial, writer: draft.writer }
      );
      if (!message) return window.close();
      showError(message);
    } catch {
      showError('Could not save summary settings. Reopen this window and try again.');
    }
    refresh();
  };
}

try {
  const result = await api.read();
  if (result.error) showError(result.error);
  else edit(result.settings);
} catch {
  showError('Could not load summary settings. Reopen this window and try again.');
}
