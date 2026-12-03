const $ = id => document.getElementById(id);
const queue = [];
const MAX_FILE = 100 * 1024 * 1024;
let busy = false;
const sizeText = size => size < 1024 * 1024 ? `${(size / 1024).toFixed(1)} КиБ` : `${(size / 1024 / 1024).toFixed(1)} МиБ`;

function render() {
  $('file-list').replaceChildren();
  for (const item of queue) {
    const row = document.createElement('li');
    const icon = document.createElement('span');
    icon.className = 'file-icon';
    icon.textContent = 'TGZ';
    const info = document.createElement('div');
    info.className = 'file-info';
    const name = document.createElement('span');
    name.className = 'file-name';
    name.textContent = item.file.name;
    const meta = document.createElement('span');
    meta.className = 'file-meta';
    meta.textContent = sizeText(item.file.size);
    const status = document.createElement('span');
    status.className = 'file-status ' + item.state;
    status.textContent = item.message;
    info.append(name, meta, status);
    const remove = document.createElement('button');
    remove.type = 'button';
    remove.className = 'remove';
    remove.textContent = '×';
    remove.setAttribute('aria-label', 'Убрать ' + item.file.name);
    remove.disabled = busy;
    remove.onclick = () => { queue.splice(queue.indexOf(item), 1); render(); };
    row.append(icon, info, remove);
    $('file-list').append(row);
  }
  const pending = queue.filter(item => item.state !== 'success').length;
  const success = queue.length - pending;
  $('queue-count').textContent = queue.length ? `Файлов: ${queue.length} · ${sizeText(queue.reduce((sum, item) => sum + item.file.size, 0))}` : 'Очередь пуста';
  $('empty-state').hidden = queue.length > 0;
  $('clear').disabled = busy || !queue.length;
  $('upload').disabled = busy || !pending;
  $('upload').textContent = busy ? 'Загрузка…' : queue.some(item => item.state === 'error') ? 'Повторить незагруженные' : 'Загрузить в Nexus';
  $('summary').textContent = busy ? `Загружено: ${success} из ${queue.length}` : queue.length ? `Загружено: ${success} · Осталось: ${pending}` : 'Готово к добавлению файлов';
  $('connection-fields').disabled = busy;
  $('drop-zone').disabled = busy;
}

function addFiles(files) {
  if (busy) return;
  const notices = [];
  for (const file of files) {
    if (!/\.tgz$/i.test(file.name)) { notices.push(`${file.name}: нужен файл .tgz.`); continue; }
    if (!file.size || file.size > MAX_FILE) { notices.push(`${file.name}: размер должен быть от 1 байта до 100 МиБ.`); continue; }
    if (queue.some(item => item.file.name === file.name && item.file.size === file.size && item.file.lastModified === file.lastModified)) continue;
    queue.push({ file, state: 'pending', message: 'В очереди' });
  }
  $('notice').textContent = notices.join('\n');
  render();
}

$('drop-zone').onclick = () => $('file-input').click();
$('file-input').onchange = event => { addFiles(event.target.files); event.target.value = ''; };
// Prevent the browser from navigating to dropped files outside the drop zone.
window.addEventListener('dragover', event => event.preventDefault());
window.addEventListener('drop', event => event.preventDefault());
let dragDepth = 0;
$('drop-zone').addEventListener('dragenter', event => { event.preventDefault(); dragDepth++; if (!busy) $('drop-zone').classList.add('dragging'); });
$('drop-zone').addEventListener('dragleave', () => { if (--dragDepth <= 0) $('drop-zone').classList.remove('dragging'); });
$('drop-zone').addEventListener('drop', event => {
  event.preventDefault(); dragDepth = 0; $('drop-zone').classList.remove('dragging'); addFiles(event.dataTransfer.files);
});
$('clear').onclick = () => { queue.length = 0; $('notice').textContent = ''; render(); };
$('show-password').onclick = () => {
  const show = $('password').type === 'password';
  $('password').type = show ? 'text' : 'password';
  $('show-password').textContent = show ? 'Скрыть' : 'Показать';
  $('show-password').setAttribute('aria-pressed', String(show));
};

function send(item, config) {
  return new Promise((resolve, reject) => {
    const xhr = new XMLHttpRequest();
    xhr.open('POST', '/api/upload');
    xhr.timeout = 135_000;
    xhr.setRequestHeader('Content-Type', 'application/octet-stream');
    xhr.setRequestHeader('X-Nexus-Url', config.url);
    xhr.setRequestHeader('X-Nexus-Repository', config.repository);
    xhr.setRequestHeader('Authorization', config.authorization);
    xhr.setRequestHeader('X-File-Name', encodeURIComponent(item.file.name));
    xhr.upload.onprogress = event => {
      item.message = event.lengthComputable && event.loaded < event.total ? `Передача в локальный сервис: ${Math.round(event.loaded / event.total * 100)}%` : 'Ожидание подтверждения Nexus…';
      render();
    };
    xhr.onload = () => {
      let data;
      try { data = JSON.parse(xhr.responseText); } catch { reject(new Error('Некорректный ответ локального сервиса.')); return; }
      if (xhr.status === 200 && data.ok) resolve();
      else reject(new Error(data.error ?? `Ошибка HTTP ${xhr.status}`));
    };
    xhr.onerror = () => reject(new Error('Локальный сервис недоступен. Проверьте, что он запущен.'));
    xhr.ontimeout = () => reject(new Error('Истекло время ожидания. Проверьте Nexus перед повтором: пакет мог загрузиться.'));
    xhr.send(item.file);
  });
}

$('upload-form').onsubmit = async event => {
  event.preventDefault();
  if (busy || !$('upload-form').reportValidity()) return;
  const url = $('nexus-url').value.trim();
  const repository = $('repository').value.trim();
  try {
    const parsed = new URL(url);
    if (!['http:', 'https:'].includes(parsed.protocol) || parsed.username || parsed.password || parsed.search || parsed.hash || /\/repository(?:\/|$)/i.test(parsed.pathname)) throw new Error();
  } catch { $('notice').textContent = 'Укажите базовый HTTP(S) URL Nexus без /repository/…, credentials и query-параметров.'; return; }
  // Encode UTF-8 credentials, including non-Latin characters.
  const bytes = new TextEncoder().encode($('username').value + ':' + $('password').value);
  const config = { url, repository, authorization: 'Basic ' + btoa(Array.from(bytes, byte => String.fromCharCode(byte)).join('')) };
  busy = true;
  $('notice').textContent = '';
  render();
  try {
    for (const item of queue.filter(item => item.state !== 'success')) {
      item.state = 'uploading'; item.message = 'Передача в локальный сервис…'; render();
      try { await send(item, config); item.state = 'success'; item.message = 'Загружен в Nexus'; }
      catch (error) { item.state = 'error'; item.message = error.message; }
      render();
    }
  } finally { busy = false; render(); }
};
render();
