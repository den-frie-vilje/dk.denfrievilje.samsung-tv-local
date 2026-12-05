/*
 * The list of apps that get a button of their own on a TV's remote page. One script for both places
 * it shows: the step when adding a TV (drivers/pair/remote_apps) and the app's Configure page
 * (settings/, a copy that test/views.test.mts keeps identical), each passing its own way to load and save the choice.
 * Checkboxes from Homey's style library: apps.developer.homey.app/advanced/custom-views/html-and-css-styling
 */
window.remoteAppChooser = function (container, load, save, translate, add) {
  var group = document.createElement('div');
  group.className = 'homey-form-group';
  var set = document.createElement('fieldset');
  set.className = 'homey-form-checkbox-set';
  var status = document.createElement('p');
  status.className = 'status';
  status.setAttribute('role', 'status');
  group.appendChild(set);
  group.appendChild(status);
  container.appendChild(group);

  var saving = Promise.resolve();
  function fail(error) {
    status.textContent = (error && error.message) || String(error);
  }

  function addCheckbox(app, checked) {
    var label = document.createElement('label');
    label.className = 'homey-form-checkbox';
    var input = document.createElement('input');
    input.className = 'homey-form-checkbox-input';
    input.type = 'checkbox';
    input.value = app.id;
    input.checked = checked;
    input.addEventListener('change', choose);
    var mark = document.createElement('span');
    mark.className = 'homey-form-checkbox-checkmark';
    var text = document.createElement('span');
    text.className = 'homey-form-checkbox-text';
    text.textContent = app.name;
    label.appendChild(input);
    label.appendChild(mark);
    label.appendChild(text);
    set.appendChild(label);
  }

  // an app the TV does not list, added by the address of its page in Samsung's catalogue; the TV is asked for it
  if (add) {
    var field = document.createElement('div');
    field.className = 'homey-form-group';
    var fieldLabel = document.createElement('label');
    fieldLabel.className = 'homey-form-label';
    fieldLabel.textContent = translate('apps.add_label');
    var address = document.createElement('input');
    address.className = 'homey-form-input';
    address.type = 'text';
    address.id = 'add-app-' + Math.random().toString(36).slice(2);
    address.setAttribute('autocomplete', 'off');
    fieldLabel.htmlFor = address.id;
    var hint = document.createElement('p');
    hint.className = 'status';
    hint.textContent = translate('apps.add_hint');
    var button = document.createElement('button');
    button.className = 'homey-button-secondary-shadow-full';
    button.type = 'button';
    button.textContent = translate('apps.add_button');
    button.addEventListener('click', function () {
      if (!address.value.trim()) return;
      button.disabled = true;
      status.textContent = '';
      add(address.value)
        .then(function (app) {
          var existing = set.querySelector('input[value="' + app.id.replace(/"/g, '') + '"]');
          if (existing) existing.checked = true;
          else addCheckbox(app, true);
          address.value = '';
          choose();
        })
        .catch(fail)
        .then(function () {
          button.disabled = false;
        });
    });
    field.appendChild(fieldLabel);
    field.appendChild(address);
    field.appendChild(hint);
    container.appendChild(field);
    container.appendChild(button);
  }

  function choose() {
    var ids = Array.prototype.slice
      .call(set.querySelectorAll('input:checked'))
      .map(function (input) {
        return input.value;
      });
    saving = saving
      .then(function () {
        return save(ids);
      })
      .catch(fail);
  }

  status.textContent = translate('apps.loading');
  load()
    .then(function (choice) {
      status.textContent = !choice.listed
        ? translate('apps.tv_off')
        : choice.apps.length
          ? ''
          : translate('apps.none');
      choice.apps.forEach(function (app) {
        addCheckbox(app, choice.chosen.indexOf(app.id) !== -1);
      });
    })
    .catch(fail);

  // resolves once the last choice is saved, so a step can move on without losing it
  return {
    saved: function () {
      return saving;
    },
  };
};
