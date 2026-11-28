// Optional. Copy to hub.config.js to pre-connect a hosted copy of the hub to
// one brand's sheet (useful when you host a separate hub per brand or client).
// Leave it out for a shared hub where each user connects their own sheet.
window.HUB_CONFIG = {
  label: 'Brand name',
  apiUrl: 'https://script.google.com/macros/s/XXXXXXXX/exec',
  key: '' // leave blank to have the user paste the hub key
};
