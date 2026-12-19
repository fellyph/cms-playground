export default {
  name: 'drupal',
  label: 'Drupal',
  aliases: ['drupal'],
  defaultPhp: '8.4',
  supportedPhp: ['8.3', '8.4', '8.5'],
  // The adapter uses Drupal 11's document root and supports PHP 8.3 and 8.4.
  defaultVersion: '11.4.13',
  adminPath: '/user/login',
  cliEntrypoint: null,
};
