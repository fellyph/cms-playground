// Help and argument parsing run before the CLI loads the selected CMS.
import joomla from '@cms-playground/joomla/metadata';
import wordpress from '@cms-playground/wordpress/metadata';
import drupal from '@cms-playground/drupal/metadata';
import typo3 from '@cms-playground/typo3/metadata';
import kirby from '@cms-playground/kirby/metadata';
import laravel from '@cms-playground/laravel/metadata';

export const builtinAdapters = [joomla, wordpress, drupal, typo3, kirby, laravel];
export const builtinAliases = Object.fromEntries(
  builtinAdapters.flatMap(({ name, aliases }) => [name, ...aliases].map((alias) => [alias, name]))
);
