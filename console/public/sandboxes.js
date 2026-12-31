// Keep existing bookmarks working after moving the launcher into the Console.
const destination = new URL("./", location.href);
const tenant = new URL(location.href).searchParams.get("tenant");
if (tenant) destination.searchParams.set("tenant", tenant);
destination.searchParams.set("sandbox", "new");
location.replace(destination.href);
