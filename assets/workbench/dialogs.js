let modalResolver = null;

function finishModal(value) {
  if (!modalResolver) return;
  const resolve = modalResolver;
  modalResolver = null;
  $("modalBackdrop").hidden = true;
  resolve(value);
}

function openModal({ title, message = "", fields = [], confirmText = t("Confirm"), danger = false }) {
  if (modalResolver) finishModal(null);
  return new Promise((resolve) => {
    modalResolver = resolve;
    $("modalTitle").textContent = title;
    $("modalMessage").textContent = message;
    $("modalMessage").classList.toggle("hidden", !message);
    $("modalConfirm").textContent = confirmText;
    $("modalConfirm").classList.toggle("danger-button", danger);
    const holder = $("modalFields");
    holder.replaceChildren();
    for (const field of fields) {
      const label = document.createElement("label");
      label.className = "modal-field";
      const caption = document.createElement("span");
      caption.textContent = field.label;
      let input;
      if (field.type === "checkbox") {
        label.classList.add("checkbox-field");
        input = document.createElement("input");
        input.type = "checkbox";
        input.name = field.name;
        input.checked = field.checked === true;
      } else if (field.type === "select") {
        input = document.createElement("select");
        input.name = field.name;
        for (const option of field.options || []) {
          const item = document.createElement("option");
          item.value = typeof option === "string" ? option : option.value;
          item.textContent = typeof option === "string" ? option : option.label;
          input.appendChild(item);
        }
        input.value = field.value || input.options[0]?.value || "";
      } else {
        input = document.createElement("input");
        input.type = field.type === "password" ? "password" : "text";
        input.name = field.name;
        input.value = field.value || "";
        input.placeholder = field.placeholder || "";
        input.autocomplete = field.type === "password" ? "new-password" : "off";
        input.spellcheck = false;
      }
      if (field.type === "checkbox") label.append(input, caption);
      else label.append(caption, input);
      holder.appendChild(label);
    }
    $("modalBackdrop").hidden = false;
    const first = holder.querySelector("input, select");
    if (first) {
      first.focus();
      if (typeof first.select === "function") first.select();
    } else {
      $("modalConfirm").focus();
    }
  });
}

$("modalCancel").addEventListener("click", () => finishModal(null));
$("modalBackdrop").addEventListener("click", (event) => {
  if (event.target === $("modalBackdrop")) finishModal(null);
});
$("modalForm").addEventListener("submit", (event) => {
  event.preventDefault();
  const values = {};
  for (const input of $("modalFields").querySelectorAll("input, select")) {
    values[input.name] = input.type === "checkbox" ? input.checked : input.value;
  }
  finishModal({ values });
});
