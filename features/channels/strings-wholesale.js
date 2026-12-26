// Strings for tracked wholesale preorders and the POS hand-off link, in
// English, French and Spanish. strings.js merges them into its table, so
// the panel and the tests see one table per language.
export const more = {
  en: {
    draftNote:
      "A draft order cannot carry a Shopify purchase option, so the ship date is written on the line as an attribute. PreStockIt tracks the draft as a wholesale preorder: it is listed below, counts against the product's quantity cap, and the buyer is emailed if the ship date moves. Once the buyer completes the draft, they receive the preorder confirmation with a link to cancel.",
    posNote:
      "Shopify POS cannot take payment for a preorder purchase option. With the PreStockIt POS extension, staff choose the variant and quantity and hand the customer a link, by email or as a QR code, to complete the preorder online, or register them for a restock alert.",
    draftCap:
      "Only {left} unit(s) are left under this product's quantity cap. Nothing was created.",
    draftCatalog:
      "This company location has no active catalog that includes this product, so its buyers cannot order it. Add the product to one of the location's catalogs in Shopify, then try again.",
    draftEligibility:
      "The app could not confirm that this company location may buy this product. Nothing was created.",
    wholesaleHeading: "Wholesale preorders",
    wholesaleMarker: "Wholesale",
    wholesaleSummary:
      "Wholesale preorders (draft orders, counted separately from the order figures): {orders} order(s) with {units} unit(s), and {drafts} open draft(s) with {draftUnits} unit(s).",
    wholesaleHidden:
      "Your role cannot view orders, so the list of wholesale preorders is hidden.",
    wholesaleShips: "Ships on or after {date}",
    wholesaleTest: "Test order",
    wholesaleUnnamed: "Company not recorded",
    wholesaleStates: {
      pending: "Waiting for Shopify to confirm the draft",
      draft: "Draft order, not completed by the buyer yet",
      ordered: "Order placed",
      fulfilled: "Fulfilled",
      cancelled: "Cancelled",
      deleted: "Draft deleted",
    },
    wholesaleCancel: "Cancel and delete the draft",
    wholesaleCancelDone: "The draft order was deleted.",
    wholesaleCancelPending:
      "Shopify has not confirmed the deletion yet. Do not repeat it. This list updates when Shopify confirms.",
    wholesaleCancelOrdered:
      "The buyer has already completed this draft, so it is now an order. The buyer can cancel it from the link in their confirmation email.",
    wholesaleCancelRefused:
      "Shopify did not delete the draft order, for example because the buyer is checking out. Nothing was changed.",
    posReportSummary:
      "Last 30 days: {links} preorder link(s) handed over in store, {opened} opened, {orders} online order(s) with {units} unit(s).",
    posReportPlace:
      "POS location {location} · staff {staff}: {links} link(s), {orders} order(s)",
    posReportUnknown: "not reported",
    delay: {
      subject: "New ship date for your preorder {order}",
      intro:
        "The expected ship date of your wholesale preorder from {store} has changed.",
      item: "{count} × {title}",
      was: "Previous date: {was}",
      now: "New date: on or after {date}",
      estimate:
        "Ship dates are estimates. We will email you if the date changes again.",
      cancel: "You can cancel this preorder until one of its items ships.",
      manage: "Manage or cancel your preorder",
    },
    handoffPage: {
      title: "Your preorder",
      quantity: "Quantity: {count}",
      ships: "Expected to ship on or after {date}",
      terms:
        "You pay online at checkout. The ship date and the cancellation terms are shown again before you pay.",
      continue: "Continue to preorder",
      view: "View the product",
      gone: "This link is no longer valid. Ask the store for a new one.",
      ended:
        "This preorder is no longer open. The product page shows what is available now.",
    },
  },
  fr: {
    draftNote:
      "Une commande provisoire ne peut pas porter une option d'achat Shopify : la date d'expédition est donc inscrite sur la ligne comme attribut. PreStockIt suit la commande provisoire comme une précommande en gros : elle figure dans la liste ci-dessous, compte dans la limite de quantité du produit, et l'acheteur est prévenu par e-mail si la date d'expédition change. Quand l'acheteur finalise la commande provisoire, il reçoit la confirmation de précommande avec un lien pour annuler.",
    posNote:
      "Shopify POS ne peut pas encaisser une option d'achat en précommande. Avec l'extension POS de PreStockIt, le personnel choisit la variante et la quantité et remet au client un lien, par e-mail ou sous forme de code QR, pour finaliser la précommande en ligne, ou l'inscrit à une alerte de retour en stock.",
    draftCap:
      "Il ne reste que {left} unité(s) sous la limite de quantité de ce produit. Rien n'a été créé.",
    draftCatalog:
      "Ce site d'entreprise n'a aucun catalogue actif contenant ce produit : ses acheteurs ne peuvent pas le commander. Ajoutez le produit à l'un des catalogues du site dans Shopify, puis réessayez.",
    draftEligibility:
      "L'application n'a pas pu confirmer que ce site d'entreprise peut acheter ce produit. Rien n'a été créé.",
    wholesaleHeading: "Précommandes en gros",
    wholesaleMarker: "Vente en gros",
    wholesaleSummary:
      "Précommandes en gros (commandes provisoires, comptées à part des chiffres de commandes) : {orders} commande(s) pour {units} unité(s), et {drafts} commande(s) provisoire(s) ouverte(s) pour {draftUnits} unité(s).",
    wholesaleHidden:
      "Votre rôle ne permet pas de voir les commandes : la liste des précommandes en gros est masquée.",
    wholesaleShips: "Expédition à partir du {date}",
    wholesaleTest: "Commande de test",
    wholesaleUnnamed: "Entreprise non enregistrée",
    wholesaleStates: {
      pending:
        "En attente de confirmation de la commande provisoire par Shopify",
      draft: "Commande provisoire, pas encore finalisée par l'acheteur",
      ordered: "Commande passée",
      fulfilled: "Traitée",
      cancelled: "Annulée",
      deleted: "Commande provisoire supprimée",
    },
    wholesaleCancel: "Annuler et supprimer la commande provisoire",
    wholesaleCancelDone: "La commande provisoire a été supprimée.",
    wholesaleCancelPending:
      "Shopify n'a pas encore confirmé la suppression. Ne la répétez pas. Cette liste se met à jour quand Shopify confirme.",
    wholesaleCancelOrdered:
      "L'acheteur a déjà finalisé cette commande provisoire : c'est maintenant une commande. L'acheteur peut l'annuler depuis le lien de son e-mail de confirmation.",
    wholesaleCancelRefused:
      "Shopify n'a pas supprimé la commande provisoire, par exemple parce que l'acheteur est en train de payer. Rien n'a été modifié.",
    posReportSummary:
      "30 derniers jours : {links} lien(s) de précommande remis en magasin, {opened} ouvert(s), {orders} commande(s) en ligne pour {units} unité(s).",
    posReportPlace:
      "Emplacement POS {location} · personnel {staff} : {links} lien(s), {orders} commande(s)",
    posReportUnknown: "non indiqué",
    delay: {
      subject: "Nouvelle date d'expédition pour votre précommande {order}",
      intro:
        "La date d'expédition prévue de votre précommande en gros auprès de {store} a changé.",
      item: "{count} × {title}",
      was: "Date précédente : {was}",
      now: "Nouvelle date : à partir du {date}",
      estimate:
        "Les dates d'expédition sont des estimations. Nous vous écrirons si la date change de nouveau.",
      cancel:
        "Vous pouvez annuler cette précommande tant qu'aucun de ses articles n'a été expédié.",
      manage: "Gérer ou annuler votre précommande",
    },
    handoffPage: {
      title: "Votre précommande",
      quantity: "Quantité : {count}",
      ships: "Expédition prévue à partir du {date}",
      terms:
        "Vous payez en ligne au moment de la commande. La date d'expédition et les conditions d'annulation sont affichées de nouveau avant le paiement.",
      continue: "Continuer vers la précommande",
      view: "Voir le produit",
      gone: "Ce lien n'est plus valide. Demandez-en un nouveau à la boutique.",
      ended:
        "Cette précommande n'est plus ouverte. La page du produit indique ce qui est disponible maintenant.",
    },
  },
  es: {
    draftNote:
      "Un pedido preliminar no puede llevar una opción de compra de Shopify, así que la fecha de envío se escribe en la línea como atributo. PreStockIt sigue el pedido preliminar como una preventa mayorista: aparece en la lista de abajo, cuenta para el límite de cantidad del producto y el comprador recibe un correo si la fecha de envío cambia. Cuando el comprador completa el pedido preliminar, recibe la confirmación de la preventa con un enlace para cancelar.",
    posNote:
      "Shopify POS no puede cobrar una opción de compra en preventa. Con la extensión POS de PreStockIt, el personal elige la variante y la cantidad y entrega al cliente un enlace, por correo o como código QR, para completar la preventa online, o lo registra para un aviso de reposición.",
    draftCap:
      "Solo quedan {left} unidad(es) bajo el límite de cantidad de este producto. No se creó nada.",
    draftCatalog:
      "Esta sucursal de la empresa no tiene ningún catálogo activo que incluya este producto, así que sus compradores no pueden pedirlo. Añade el producto a uno de los catálogos de la sucursal en Shopify e inténtalo de nuevo.",
    draftEligibility:
      "La aplicación no pudo confirmar que esta sucursal de la empresa pueda comprar este producto. No se creó nada.",
    wholesaleHeading: "Preventas mayoristas",
    wholesaleMarker: "Mayorista",
    wholesaleSummary:
      "Preventas mayoristas (pedidos preliminares, contadas aparte de las cifras de pedidos): {orders} pedido(s) con {units} unidad(es), y {drafts} pedido(s) preliminar(es) abierto(s) con {draftUnits} unidad(es).",
    wholesaleHidden:
      "Tu rol no puede ver pedidos, así que la lista de preventas mayoristas está oculta.",
    wholesaleShips: "Envío a partir del {date}",
    wholesaleTest: "Pedido de prueba",
    wholesaleUnnamed: "Empresa no registrada",
    wholesaleStates: {
      pending: "A la espera de que Shopify confirme el pedido preliminar",
      draft: "Pedido preliminar, aún no completado por el comprador",
      ordered: "Pedido realizado",
      fulfilled: "Preparado",
      cancelled: "Cancelado",
      deleted: "Pedido preliminar eliminado",
    },
    wholesaleCancel: "Cancelar y eliminar el pedido preliminar",
    wholesaleCancelDone: "El pedido preliminar se eliminó.",
    wholesaleCancelPending:
      "Shopify aún no ha confirmado la eliminación. No la repitas. Esta lista se actualiza cuando Shopify confirma.",
    wholesaleCancelOrdered:
      "El comprador ya completó este pedido preliminar, así que ahora es un pedido. El comprador puede cancelarlo desde el enlace de su correo de confirmación.",
    wholesaleCancelRefused:
      "Shopify no eliminó el pedido preliminar, por ejemplo porque el comprador está pagando. No se cambió nada.",
    posReportSummary:
      "Últimos 30 días: {links} enlace(s) de preventa entregado(s) en tienda, {opened} abierto(s), {orders} pedido(s) online con {units} unidad(es).",
    posReportPlace:
      "Ubicación POS {location} · personal {staff}: {links} enlace(s), {orders} pedido(s)",
    posReportUnknown: "sin indicar",
    delay: {
      subject: "Nueva fecha de envío para tu preventa {order}",
      intro:
        "La fecha de envío prevista de tu preventa mayorista en {store} ha cambiado.",
      item: "{count} × {title}",
      was: "Fecha anterior: {was}",
      now: "Nueva fecha: a partir del {date}",
      estimate:
        "Las fechas de envío son estimaciones. Te escribiremos si la fecha vuelve a cambiar.",
      cancel:
        "Puedes cancelar esta preventa hasta que se envíe uno de sus artículos.",
      manage: "Gestionar o cancelar tu preventa",
    },
    handoffPage: {
      title: "Tu preventa",
      quantity: "Cantidad: {count}",
      ships: "Envío previsto a partir del {date}",
      terms:
        "Pagas online al finalizar la compra. La fecha de envío y las condiciones de cancelación se muestran de nuevo antes de pagar.",
      continue: "Continuar con la preventa",
      view: "Ver el producto",
      gone: "Este enlace ya no es válido. Pide uno nuevo en la tienda.",
      ended:
        "Esta preventa ya no está abierta. La página del producto muestra lo que está disponible ahora.",
    },
  },
};
