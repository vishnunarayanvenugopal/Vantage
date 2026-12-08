const byId = (id) => document.getElementById(id);
const workspace = byId('workspace');
const composer = byId('composer');
const prompt = byId('prompt');
const messages = byId('messages');
const conversation = byId('conversation');
const cards = byId('cards');
const startMic = byId('mic-start');
const stopMic = byId('mic-stop');
const transcript = byId('transcript');
const viewTitle = byId('view-title');
const viewDetail = byId('view-detail');
const views = new Map();
let timer;
let activeView;
let sampleIndex = 0;
const voiceSamples = [[
  'Show my last',
  'seven days of weight.',
  'Include the daily weigh-ins so I can see how they moved over the week,',
  'and show the average next to the chart.',
], ['Add energy', 'to this dashboard.']];

const daily = {
  title: 'Your daily space',
  detail: 'Ask a question or choose an example to see how the workspace responds.',
  cards: [
    ['Latest weight', '82.4 kg', 'Sample weigh-in'],
    ['Logged energy', '1,540 kcal', '460 kcal left against the sample target'],
    ['Water logged', '1.2 L', 'Today’s sample total'],
  ],
};
const weight = {
  title: 'Your last 7 days',
  detail: 'Sample weight trend · 7 observed days',
  cards: [
    ['Weight trend', [83.1, 83.0, 83.1, 82.7, 82.8, 82.5, 82.4], '83.1 → 82.4 kg · oldest to newest'],
    ['Average weight', '82.8 kg', 'Seven sample weigh-ins'],
  ],
};
const food = {
  title: 'Food history',
  detail: 'Today’s sample food log',
  cards: [
    ['Breakfast', 'Milk + chapati', 'Example entry'],
    ['Logged energy', '1,540 kcal', '460 kcal left against the sample target'],
  ],
};

function setMode(mode) {
  const showingVoice = mode !== 'idle' && mode !== 'chat';
  workspace.dataset.mode = mode;
  byId('voice').hidden = !showingVoice;
  conversation.hidden = mode === 'idle';
  composer.hidden = showingVoice;
  byId('examples').hidden = mode !== 'idle';
  if (mode === 'idle') byId('examples').before(composer);
  if (mode === 'chat') byId('dock').append(composer);
}

function message(role, text) {
  const followsLatest = messages.scrollHeight - messages.clientHeight - messages.scrollTop <= 8;
  const row = document.createElement('li');
  row.dataset.role = role;
  const label = document.createElement('strong');
  label.textContent = role;
  row.append(label, document.createTextNode(text));
  messages.append(row);
  resizeHistory();
  if (followsLatest) messages.scrollTop = messages.scrollHeight;
}

function resizeHistory() {
  const recentStart = messages.children[Math.max(0, messages.children.length - 3)];
  const latest = messages.lastElementChild;
  if (!latest) return;
  const padding = parseFloat(getComputedStyle(messages).paddingBlockStart);
  const height = latest.offsetTop + latest.offsetHeight - recentStart.offsetTop;
  messages.style.setProperty('--recent-height', `${Math.ceil(height + 2 * padding)}px`);
}

window.addEventListener('resize', resizeHistory);
new ResizeObserver(() => {
  workspace.style.setProperty('--dock-clearance', `${conversation.offsetHeight + 16}px`);
}).observe(conversation);

function showView(view, title = view.title) {
  activeView = view;
  viewTitle.textContent = title;
  viewDetail.textContent = view.detail;
  cards.replaceChildren();
  for (const [heading, value, detail] of view.cards) {
    const card = byId('card').content.cloneNode(true);
    card.querySelector('h2').textContent = heading;
    card.querySelector('p').textContent = detail;
    const metric = card.querySelector('.metric');
    if (Array.isArray(value)) {
      const bars = document.createElement('div');
      bars.className = 'spark';
      bars.setAttribute('role', 'img');
      bars.setAttribute('aria-label', `Daily weight in kg: ${value.join(', ')}`);
      for (const point of value) {
        const bar = document.createElement('span');
        bar.style.height = `${25 + (point - 82.4) * 100}%`;
        bar.title = `${point} kg`;
        bars.append(bar);
      }
      metric.append(bars);
    } else {
      metric.textContent = value;
    }
    cards.append(card);
  }
}

function showProposal(text) {
  showView(daily);
  const proposal = document.createElement('article');
  proposal.className = 'proposal';
  const heading = document.createElement('h2');
  heading.textContent = 'Review a sample entry';
  const detail = document.createElement('p');
  detail.textContent = text;
  const actions = document.createElement('div');
  actions.className = 'actions';
  for (const [label, reply] of [
    ['Confirm demo entry', 'Confirmation simulated. The sample data is unchanged.'],
    ['Cancel', 'Entry cancelled.'],
  ]) {
    const button = document.createElement('button');
    button.type = 'button';
    button.textContent = label;
    button.addEventListener('click', () => {
      proposal.remove();
      message('Vantage', reply);
      if (workspace.dataset.mode === 'chat') prompt.focus();
    });
    actions.append(button);
  }
  proposal.append(heading, detail, actions);
  cards.prepend(proposal);
}

function submit(text, { voice = false } = {}) {
  const clean = text.trim();
  if (!clean) return;
  const lower = clean.toLowerCase();
  const name = clean.match(/^save (?:this|(?:this )?dashboard|(?:this )?view) as (.+)$/i)?.[1].trim();
  const savedName = clean.match(/^(?:show|open) (?:my )?(.+)$/i)?.[1].trim();
  if (!voice) setMode('chat');
  message('You', clean);
  if (name) {
    views.set(name.toLowerCase(), { name, view: activeView });
    message('Vantage', `Saved “${name}” for this demo session. Try “Open ${name}”.`);
  } else if (savedName && views.has(savedName.toLowerCase())) {
    const saved = views.get(savedName.toLowerCase());
    showView(saved.view, saved.name);
    message('Vantage', `Opened “${saved.name}”.`);
  } else if (/^add (?:energy|calories) to/.test(lower) || /^show calories too/.test(lower)) {
    showView({ ...activeView, cards: [...activeView.cards.filter(([title]) => title !== 'Logged energy'), daily.cards[1]] });
    message('Vantage', 'Added the sample energy card to this preview.');
  } else if (/^(log|add|record)\b/.test(lower)) {
    showProposal(clean);
    message('Vantage', 'Review the sample entry before confirming.');
  } else if (/weight|weigh-in/.test(lower)) {
    showView(weight);
    message('Vantage', 'Here is the sample seven-day weight dashboard.');
  } else if (/food|calor|energy/.test(lower)) {
    showView(food);
    message('Vantage', 'Here is the sample food and energy dashboard.');
  } else {
    message('Vantage', 'Try asking for weight, food history, or “Save this as Weekly check-in”.');
  }
  if (!voice) {
    prompt.value = '';
    resizePrompt();
    prompt.focus();
  }
}

function resizePrompt() {
  prompt.style.height = 'auto';
  prompt.style.height = `${prompt.scrollHeight + 2}px`;
}

prompt.addEventListener('input', resizePrompt);
prompt.addEventListener('keydown', (event) => {
  if (event.key === 'Enter' && !event.shiftKey && !event.isComposing) {
    event.preventDefault();
    composer.requestSubmit();
  }
});
composer.addEventListener('submit', (event) => {
  event.preventDefault();
  submit(prompt.value);
});
for (const button of byId('examples').querySelectorAll('button')) {
  button.addEventListener('click', () => submit(button.textContent));
}
function finishVoice() {
  if (workspace.dataset.mode !== 'listening') return;
  const text = transcript.textContent.trim();
  if (!text) return;
  byId('voice-status').textContent = 'Sending transcript…';
  setMode('processing');
  timer = setTimeout(() => {
    submit(text, { voice: true });
    setMode('voice-ready');
    byId('voice-status').textContent = 'Sent · mic still on';
    byId('voice-next').hidden = false;
  }, 600);
}

function revealPhrase(phrases, index) {
  transcript.textContent = phrases.slice(0, index + 1).join(' ');
  transcript.scrollTop = transcript.scrollHeight;
  timer = index + 1 < phrases.length
    ? setTimeout(() => revealPhrase(phrases, index + 1), 850)
    : setTimeout(finishVoice, 1200);
}

function returnToChat() {
  clearTimeout(timer);
  setMode('chat');
  resizePrompt();
  prompt.focus();
}

function playSample() {
  const phrases = voiceSamples[sampleIndex % voiceSamples.length];
  sampleIndex += 1;
  byId('voice-next').hidden = true;
  byId('voice-status').textContent = 'Listening · sends after a pause';
  transcript.textContent = '';
  setMode('listening');
  stopMic.focus();
  timer = setTimeout(() => revealPhrase(phrases, 0), 400);
}

startMic.addEventListener('click', () => {
  sampleIndex = 0;
  playSample();
});
byId('voice-next').addEventListener('click', playSample);
stopMic.addEventListener('click', returnToChat);
byId('profile').addEventListener('click', () => byId('profile-dialog').showModal());
byId('session').addEventListener('click', () => {
  clearTimeout(timer);
  views.clear();
  messages.replaceChildren();
  prompt.value = '';
  transcript.textContent = '';
  showView(daily);
  setMode('idle');
  workspace.hidden = true;
  byId('signed-out').hidden = false;
  byId('profile').hidden = true;
  byId('session').hidden = true;
  byId('sign-in').focus();
});
byId('sign-in').addEventListener('click', () => {
  workspace.hidden = false;
  byId('signed-out').hidden = true;
  byId('profile').hidden = false;
  byId('session').hidden = false;
  resizePrompt();
  prompt.focus();
});
showView(daily);
