// @ts-check
import { workspaceLogin } from './routes.js';

const options = new URLSearchParams(location.search);
const link = document.querySelector('[data-promo-login]');
if (link instanceof HTMLAnchorElement) {
  link.href = workspaceLogin(location.origin, options.get('from'));
}

const receive = document.querySelector('[data-promo-receive]');
if (receive instanceof HTMLTemplateElement && options.get('receive') === '1') {
  receive.replaceWith(receive.content);
}

const upload = document.querySelector('[data-promo-upload]');
if (options.get('upload') === 'public' && link instanceof HTMLAnchorElement) {
  link.href = '/?upload=1';
  link.textContent = '进入公开上传';
} else if (upload instanceof HTMLTemplateElement && options.get('upload') === 'guest') {
  upload.replaceWith(upload.content);
}
