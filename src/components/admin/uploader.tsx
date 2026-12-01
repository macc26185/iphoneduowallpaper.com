"use client";

/* eslint-disable @next/next/no-img-element -- local object URL previews */
import { AlertTriangle, CheckCircle2, ChevronDown, ImagePlus, Loader2, Trash2, UploadCloud, X } from "lucide-react";
import Link from "next/link";
import { useRouter } from "next/navigation";
import { useEffect, useId, useRef, useState } from "react";
import { toast } from "sonner";
import { createUploadTicket, createWallpaper } from "@/app/admin/actions/wallpapers";
import {
  ACCEPTED_TYPES,
  detectMimeType,
  processImage,
  readDimensions,
  uploadToStorage,
} from "@/lib/admin/image-client";
import { siteUrl } from "@/lib/env";
import { cn, formatBytes, screenFit, slugify, titleFromFilename } from "@/lib/utils";
import { Switch, TagInput } from "./client";
import { FocalPicker } from "./focal-picker";
import { RichTextEditor } from "./rich-text-editor";
import { Card, Field, buttonClass, inputClass } from "./ui";
import {
  CategorySelect,
  CharCount,
  DescriptionWords,
  ChipMultiSelect,
  StatusToggle,
  type TaxonomyOption,
} from "./wallpaper-fields";

type ItemStatus = "queued" | "processing" | "uploading" | "saving" | "done" | "error";

/** What the batch panel sets in one go; every file starts from it and can then go its own way. */
interface BatchFields {
  categoryId: string | null;
  deviceIds: string[];
  tags: string[];
  publishStatus: "draft" | "published";
  isFeatured: boolean;
}

interface QueueItem extends BatchFields {
  key: string;
  file: File;
  objectUrl: string;
  // Everything below is per file, because it has to differ from wallpaper to wallpaper.
  title: string;
  description: string;
  about: string;
  slug: string;
  seoTitle: string;
  seoDescription: string;
  focalX: number;
  focalY: number;
  lockScreenFriendly: boolean;
  expanded: boolean;
  status: ItemStatus;
  progress: number;
  width?: number;
  height?: number;
  error?: string;
  resultId?: string;
}

interface DeviceOption extends TaxonomyOption {
  width: number;
  height: number;
}

const MAX_FILE_BYTES = 40 * 1024 * 1024;
const CONCURRENCY = 2;

const isPending = (item: QueueItem) => item.status === "queued" || item.status === "error";

export function Uploader({
  categories,
  devices,
}: {
  categories: TaxonomyOption[];
  devices: DeviceOption[];
}) {
  const router = useRouter();
  const inputRef = useRef<HTMLInputElement>(null);
  const [items, setItems] = useState<QueueItem[]>([]);
  const [dragging, setDragging] = useState(false);
  const [running, setRunning] = useState(false);

  const [batch, setBatch] = useState<BatchFields>({
    categoryId: null,
    deviceIds: devices.map((device) => device.id),
    tags: [],
    publishStatus: "published",
    isFeatured: false,
  });

  const itemsRef = useRef(items);
  useEffect(() => {
    itemsRef.current = items;
  }, [items]);

  // Release object URLs when the page unmounts.
  useEffect(() => () => itemsRef.current.forEach((item) => URL.revokeObjectURL(item.objectUrl)), []);

  useEffect(() => {
    if (!running) return;
    const warn = (event: BeforeUnloadEvent) => event.preventDefault();
    window.addEventListener("beforeunload", warn);
    return () => window.removeEventListener("beforeunload", warn);
  }, [running]);

  function patch(key: string, update: Partial<QueueItem>) {
    setItems((current) => current.map((item) => (item.key === key ? { ...item, ...update } : item)));
  }

  /** The panel applies to the batch, so a change there reaches every file still waiting. */
  function updateBatch(update: Partial<BatchFields>) {
    setBatch((current) => ({ ...current, ...update }));
    setItems((current) => current.map((item) => (isPending(item) ? { ...item, ...update } : item)));
  }

  function addFiles(fileList: FileList | File[]) {
    const accepted: QueueItem[] = [];
    for (const file of Array.from(fileList)) {
      const type = detectMimeType(file);
      if (!ACCEPTED_TYPES.includes(type)) {
        toast.error(`${file.name}: unsupported format. Use JPG, PNG, WebP or AVIF.`);
        continue;
      }
      if (file.size > MAX_FILE_BYTES) {
        toast.error(`${file.name}: larger than 40 MB.`);
        continue;
      }
      accepted.push({
        ...batch,
        key: `${file.name}-${file.size}-${file.lastModified}-${Math.random().toString(36).slice(2, 8)}`,
        file,
        objectUrl: URL.createObjectURL(file),
        title: titleFromFilename(file.name),
        description: "",
        about: "",
        slug: "",
        seoTitle: "",
        seoDescription: "",
        focalX: 0.5,
        focalY: 0.5,
        lockScreenFriendly: false,
        expanded: false,
        status: "queued",
        progress: 0,
      });
    }
    if (!accepted.length) return;
    setItems((current) => [...current, ...accepted]);
    for (const item of accepted) {
      readDimensions(item.file)
        .then((size) => patch(item.key, size))
        .catch(() => patch(item.key, { status: "error", error: "This image could not be read." }));
    }
  }

  function removeItem(key: string) {
    setItems((current) => {
      const item = current.find((entry) => entry.key === key);
      if (item) URL.revokeObjectURL(item.objectUrl);
      return current.filter((entry) => entry.key !== key);
    });
  }

  async function uploadItem(item: QueueItem) {
    const mimeType = detectMimeType(item.file);
    try {
      patch(item.key, { status: "processing", progress: 0.03, error: undefined });
      const processed = await processImage(item.file);
      patch(item.key, { width: processed.width, height: processed.height, progress: 0.1 });

      const ticket = await createUploadTicket({
        contentType: mimeType,
        size: item.file.size,
        previewType: processed.preview.type as "image/webp" | "image/jpeg",
        thumbType: processed.thumb.type as "image/webp" | "image/jpeg",
      });
      if (!ticket.ok) throw new Error(ticket.error);

      patch(item.key, { status: "uploading" });
      const parts: [Blob, typeof ticket.data.original][] = [
        [item.file, ticket.data.original],
        [processed.preview, ticket.data.preview],
        [processed.thumb, ticket.data.thumb],
      ];
      const total = parts.reduce((sum, [blob]) => sum + blob.size, 0);
      const loaded = parts.map(() => 0);
      await Promise.all(
        parts.map(([blob, target], index) =>
          uploadToStorage(target, blob, (fraction) => {
            loaded[index] = fraction * blob.size;
            patch(item.key, { progress: 0.1 + 0.82 * (loaded.reduce((a, b) => a + b, 0) / total) });
          }),
        ),
      );

      patch(item.key, { status: "saving", progress: 0.95 });
      const result = await createWallpaper({
        uploadId: ticket.data.id,
        originalKey: ticket.data.original.key,
        previewKey: ticket.data.preview.key,
        thumbKey: ticket.data.thumb.key,
        width: processed.width,
        height: processed.height,
        mimeType,
        dominantColor: processed.dominantColor,
        title: item.title.trim() || titleFromFilename(item.file.name),
        slug: item.slug.trim(),
        description: item.description.trim(),
        about: item.about.trim(),
        seoTitle: item.seoTitle.trim(),
        seoDescription: item.seoDescription.trim(),
        categoryId: item.categoryId,
        deviceIds: item.deviceIds,
        tags: item.tags,
        status: item.publishStatus,
        isFeatured: item.isFeatured,
        focalX: item.focalX,
        focalY: item.focalY,
        lockScreenFriendly: item.lockScreenFriendly,
      });
      if (!result.ok) throw new Error(result.error);
      patch(item.key, { status: "done", progress: 1, resultId: result.data.id });
      return true;
    } catch (error) {
      patch(item.key, { status: "error", error: (error as Error).message || "Upload failed." });
      return false;
    }
  }

  async function startUpload() {
    const pending = items.filter(isPending);
    if (!pending.length) return;
    setRunning(true);
    let succeeded = 0;
    const queue = [...pending];
    await Promise.all(
      Array.from({ length: Math.min(CONCURRENCY, queue.length) }, async () => {
        while (queue.length) {
          const next = queue.shift();
          if (next && (await uploadItem(next))) succeeded += 1;
        }
      }),
    );
    setRunning(false);
    if (succeeded) {
      toast.success(`${succeeded} wallpaper${succeeded === 1 ? "" : "s"} uploaded.`);
      router.refresh();
    }
    if (succeeded < pending.length) toast.error(`${pending.length - succeeded} upload(s) failed. Check the errors below.`);
  }

  const pendingCount = items.filter(isPending).length;
  const doneCount = items.filter((item) => item.status === "done").length;
  const missingDescriptions = items.filter((item) => isPending(item) && !item.description.trim()).length;

  return (
    <div className="grid gap-6 xl:grid-cols-[minmax(0,1fr)_340px]">
      <div className="space-y-4">
        <div
          role="button"
          tabIndex={0}
          onClick={() => inputRef.current?.click()}
          onKeyDown={(event) => {
            if (event.key === "Enter" || event.key === " ") inputRef.current?.click();
          }}
          onDragOver={(event) => {
            event.preventDefault();
            setDragging(true);
          }}
          onDragLeave={() => setDragging(false)}
          onDrop={(event) => {
            event.preventDefault();
            setDragging(false);
            addFiles(event.dataTransfer.files);
          }}
          className={cn(
            "flex cursor-pointer flex-col items-center justify-center rounded-[22px] border-2 border-dashed px-5 text-center transition active:scale-[0.99]",
            items.length ? "py-8 sm:py-10" : "py-12 sm:py-14",
            dragging ? "border-accent bg-accent/5" : "border-line-strong bg-elevated hover:border-accent/60",
          )}
        >
          <UploadCloud className="size-10 text-accent" strokeWidth={1.5} />
          <p className="mt-4 text-[17px] font-semibold">
            <span className="sm:hidden">{items.length ? "Tap to add more wallpapers" : "Tap to choose wallpapers"}</span>
            <span className="max-sm:hidden">Drop wallpapers here or click to browse</span>
          </p>
          <p className="mt-1 text-[13px] text-fg-2">
            JPG, PNG, WebP or AVIF · up to 40 MB each · previews and thumbnails are generated automatically
          </p>
          <input
            ref={inputRef}
            type="file"
            accept={ACCEPTED_TYPES.join(",")}
            multiple
            hidden
            onChange={(event) => {
              if (event.target.files) addFiles(event.target.files);
              event.target.value = "";
            }}
          />
        </div>

        {items.length ? (
          <Card
            title={`Upload queue (${items.length})`}
            description={
              doneCount
                ? `${doneCount} uploaded`
                : "Every part of a wallpaper page can be written here, before it goes up"
            }
            actions={
              !running && doneCount ? (
                <button
                  type="button"
                  className={buttonClass.ghost}
                  onClick={() => setItems((current) => current.filter((item) => item.status !== "done"))}
                >
                  Clear finished
                </button>
              ) : null
            }
            bodyClassName="p-0"
          >
            <ul className="divide-y divide-line">
              {items.map((item) => (
                <QueueRow
                  key={item.key}
                  item={item}
                  categories={categories}
                  devices={devices}
                  onPatch={(update) => patch(item.key, update)}
                  onRemove={() => removeItem(item.key)}
                />
              ))}
            </ul>
          </Card>
        ) : (
          <div className="rounded-[22px] bg-elevated p-6 text-[14px] leading-6 text-fg-2 shadow-card">
            <p className="flex items-center gap-2 font-semibold text-fg">
              <ImagePlus className="size-4 text-accent" />
              Tips for AdSense-friendly uploads
            </p>
            <ul className="mt-2 list-disc space-y-1 pl-5">
              <li>Only upload artwork you created, AI art you generated, or images you are licensed to share.</li>
              <li>Use at least 2670 × 1878 for Duo inner, 1398 × 2034 for Duo outer, 1320 × 2868 for Pro Max.</li>
              <li>
                Write the description, the About section and the crop right here in the queue — unique text per
                wallpaper is what SEO and approval reward.
              </li>
            </ul>
          </div>
        )}
      </div>

      <div className="space-y-4 xl:sticky xl:top-6 xl:self-start">
        <Card
          title="Apply to this batch"
          description="Set these for every file in the queue at once. Each file can still be changed on its own below."
        >
          <div className="space-y-5">
            <Field label="Status">
              <StatusToggle value={batch.publishStatus} onChange={(value) => updateBatch({ publishStatus: value })} />
            </Field>
            <Field label="Category" htmlFor="batch-category">
              <CategorySelect
                id="batch-category"
                options={categories}
                value={batch.categoryId}
                onChange={(value) => updateBatch({ categoryId: value })}
              />
            </Field>
            <Field label="Fits devices">
              <ChipMultiSelect
                options={devices}
                value={batch.deviceIds}
                onChange={(value) => updateBatch({ deviceIds: value })}
                emptyLabel="Add devices first"
              />
            </Field>
            <Field label="Tags" hint="Colors, moods, subjects — used for search.">
              <TagInput name="tags" value={batch.tags} onChange={(value) => updateBatch({ tags: value })} />
            </Field>
            <Switch
              label="Featured"
              description="Show on the home page"
              checked={batch.isFeatured}
              onChange={(value) => updateBatch({ isFeatured: value })}
            />
          </div>
        </Card>
        <div className="space-y-2">
          {missingDescriptions && !running ? (
            <p className="flex items-start gap-1.5 rounded-xl bg-warning/10 px-3 py-2 text-[12px] leading-5 text-warning">
              <AlertTriangle className="mt-0.5 size-3.5 shrink-0" />
              {missingDescriptions} of {pendingCount} still have no description. You can upload anyway and add them
              later, but unique descriptions are what AdSense looks for.
            </p>
          ) : null}
          <button
            type="button"
            onClick={startUpload}
            disabled={running || !pendingCount}
            className={cn(buttonClass.primary, "h-12 w-full text-[15px]")}
          >
            {running ? <Loader2 className="size-4 animate-spin" /> : <UploadCloud className="size-4" />}
            {running ? "Uploading…" : pendingCount ? `Upload ${pendingCount} wallpaper${pendingCount === 1 ? "" : "s"}` : "Add files to upload"}
          </button>
        </div>
      </div>
    </div>
  );
}

/** One file in the queue: the picture, its own copy of every field, and how far along it is. */
function QueueRow({
  item,
  categories,
  devices,
  onPatch,
  onRemove,
}: {
  item: QueueItem;
  categories: TaxonomyOption[];
  devices: DeviceOption[];
  onPatch: (update: Partial<QueueItem>) => void;
  onRemove: () => void;
}) {
  const uid = useId();
  const locked = !isPending(item);
  const warnings =
    item.width && item.height
      ? devices.filter((device) => {
          const level = screenFit(item.width!, item.height!, device.width, device.height).level;
          return level === "low" || level === "crop";
        })
      : [];

  return (
    <li className="p-3.5 sm:p-4">
      <div className="flex gap-3 sm:gap-4">
        <img src={item.objectUrl} alt="" className="h-20 w-12 shrink-0 rounded-lg bg-surface object-cover sm:h-24 sm:w-14" />
        <div className="min-w-0 flex-1">
          <div className="flex items-start gap-2">
            <input
              value={item.title}
              onChange={(event) => onPatch({ title: event.target.value })}
              disabled={locked}
              aria-label="Title"
              className={cn(inputClass, "py-1.5")}
            />
            {!locked ? (
              <button
                type="button"
                onClick={onRemove}
                aria-label="Remove"
                className="grid size-9 shrink-0 place-items-center rounded-full text-fg-3 hover:bg-surface hover:text-danger"
              >
                <Trash2 className="size-4" />
              </button>
            ) : null}
          </div>
          <p className="mt-1.5 truncate text-[12px] text-fg-3">
            {item.width ? `${item.width} × ${item.height} · ` : ""}
            {formatBytes(item.file.size)} · {item.file.name}
          </p>
          {warnings.length && item.status !== "done" ? (
            <p className="mt-1 flex items-center gap-1 text-[12px] text-warning">
              <AlertTriangle className="size-3.5" />
              Low resolution for {warnings.map((device) => device.name).join(", ")}
            </p>
          ) : null}

          {item.status !== "done" ? (
            <div className="mt-2.5 space-y-2.5">
              <div>
                <textarea
                  value={item.description}
                  onChange={(event) => onPatch({ description: event.target.value })}
                  disabled={locked}
                  rows={3}
                  aria-label={`Description for ${item.title}`}
                  placeholder="Describe the colors, mood and subject in 2–3 sentences. Unique text here is what SEO and AdSense reward."
                  className={cn(inputClass, "resize-y text-[13px] leading-5")}
                />
                <div className="mt-1 flex items-center justify-between gap-3">
                  <DescriptionWords value={item.description} />
                  <CharCount value={item.description} max={2000} />
                </div>
              </div>

              <button
                type="button"
                onClick={() => onPatch({ expanded: !item.expanded })}
                aria-expanded={item.expanded}
                className="inline-flex items-center gap-1 text-[12px] font-medium text-link hover:underline"
              >
                <ChevronDown className={cn("size-3.5 transition-transform", item.expanded && "rotate-180")} />
                {item.expanded ? "Hide the rest of the details" : "All the other details"}
              </button>
            </div>
          ) : null}

          {item.status !== "queued" ? (
            <div className="mt-2.5">
              {item.status === "error" ? (
                <p className="flex items-start gap-1.5 text-[12px] text-danger">
                  <X className="mt-px size-3.5 shrink-0" />
                  {item.error}
                </p>
              ) : item.status === "done" ? (
                <p className="flex items-center gap-1.5 text-[12px] text-success">
                  <CheckCircle2 className="size-3.5" />
                  Uploaded ·{" "}
                  <Link href={`/admin/wallpapers/${item.resultId}`} className="text-link hover:underline">
                    Edit details
                  </Link>
                </p>
              ) : (
                <>
                  <div className="h-1.5 overflow-hidden rounded-full bg-surface">
                    <div
                      className="h-full rounded-full bg-accent transition-[width] duration-300"
                      style={{ width: `${Math.round(item.progress * 100)}%` }}
                    />
                  </div>
                  <p className="mt-1 flex items-center gap-1.5 text-[12px] capitalize text-fg-2">
                    <Loader2 className="size-3 animate-spin" />
                    {item.status}… {Math.round(item.progress * 100)}%
                  </p>
                </>
              )}
            </div>
          ) : null}
        </div>
      </div>

      {item.expanded && item.status !== "done" ? (
        <fieldset
          disabled={locked}
          className={cn(
            "mt-3.5 space-y-5 rounded-2xl border border-line bg-surface/40 p-3.5 sm:p-4",
            locked && "pointer-events-none opacity-60",
          )}
        >
          <RowSection title="Filing">
            <div className="grid gap-4 sm:grid-cols-2">
              <Field label="Category" htmlFor={`${uid}-category`}>
                <CategorySelect
                  id={`${uid}-category`}
                  options={categories}
                  value={item.categoryId}
                  onChange={(value) => onPatch({ categoryId: value })}
                />
              </Field>
              <Field label="Status">
                <StatusToggle value={item.publishStatus} onChange={(value) => onPatch({ publishStatus: value })} />
              </Field>
            </div>
            <Field label="Tags" hint="Colors, moods, subjects — used for search.">
              <TagInput name="tags" value={item.tags} onChange={(value) => onPatch({ tags: value })} />
            </Field>
            <Field label="Fits devices">
              <ChipMultiSelect
                options={devices}
                value={item.deviceIds}
                onChange={(value) => onPatch({ deviceIds: value })}
                emptyLabel="Add devices first"
              />
            </Field>
            <Switch
              label="Featured"
              description="Highlight on the home page"
              checked={item.isFeatured}
              onChange={(value) => onPatch({ isFeatured: value })}
            />
          </RowSection>

          <RowSection
            title="About this wallpaper"
            description="Shown on the wallpaper page under its own heading. Everything else on that page is generated and repeats across the library — this is the part that is only about this picture."
          >
            <RichTextEditor
              id={`${uid}-about`}
              value={item.about}
              onChange={(value) => onPatch({ about: value })}
              rows={10}
              placeholder={
                "What is in the picture, and what it feels like.\n\n" +
                "## Where the subject sits\n\n" +
                "Say what the outer crop keeps and what the inner one shows, and whether the top is calm enough for the clock.\n\n" +
                "## Who it suits\n\n" +
                "A Lock Screen, a Home Screen behind app labels, a dark or a light clock."
              }
            />
          </RowSection>

          <RowSection
            title="Screen crops"
            description="Set where the subject is. Uploading cuts the iPhone Duo outer and inner, iPhone 18 Pro and Pro Max files around it."
          >
            {item.width && item.height ? (
              <div className="mx-auto w-full" style={{ maxWidth: item.width >= item.height ? 420 : 240 }}>
                <FocalPicker
                  src={item.objectUrl}
                  width={item.width}
                  height={item.height}
                  x={item.focalX}
                  y={item.focalY}
                  onChange={(x, y) => onPatch({ focalX: x, focalY: y })}
                />
              </div>
            ) : (
              <p className="text-[13px] text-fg-3">Reading the image…</p>
            )}
            <Switch
              label="Lock Screen friendly"
              description="The top third is calm enough for the clock; listed on the Lock Screen wallpapers page"
              checked={item.lockScreenFriendly}
              onChange={(value) => onPatch({ lockScreenFriendly: value })}
            />
          </RowSection>

          <RowSection title="Link & search listing" description="Leave the search fields empty to use smart defaults.">
            <Field label="URL slug" htmlFor={`${uid}-slug`}>
              <div className="flex gap-2">
                <input
                  id={`${uid}-slug`}
                  value={item.slug}
                  onChange={(event) => onPatch({ slug: slugify(event.target.value) })}
                  placeholder={slugify(item.title)}
                  className={cn(inputClass, "py-2 text-[14px]")}
                />
                <button
                  type="button"
                  onClick={() => onPatch({ slug: slugify(item.title) })}
                  className={cn(buttonClass.secondary, "shrink-0 whitespace-nowrap")}
                >
                  From title
                </button>
              </div>
              <span className="mt-1.5 block truncate text-[12px] text-fg-3">
                {siteUrl.replace(/^https?:\/\//, "")}/wallpapers/{item.slug || slugify(item.title) || "…"}
              </span>
            </Field>

            <Field label="SEO title" htmlFor={`${uid}-seo-title`}>
              <input
                id={`${uid}-seo-title`}
                value={item.seoTitle}
                onChange={(event) => onPatch({ seoTitle: event.target.value })}
                placeholder={item.title}
                className={cn(inputClass, "py-2 text-[14px]")}
              />
              <span className="mt-1 block text-right">
                <CharCount value={item.seoTitle} max={60} />
              </span>
            </Field>

            <Field label="Meta description" htmlFor={`${uid}-seo-description`}>
              <textarea
                id={`${uid}-seo-description`}
                value={item.seoDescription}
                onChange={(event) => onPatch({ seoDescription: event.target.value })}
                rows={2}
                placeholder="Leave empty to reuse the description above."
                className={cn(inputClass, "resize-y text-[14px] leading-5")}
              />
              <span className="mt-1 block text-right">
                <CharCount value={item.seoDescription} max={160} />
              </span>
            </Field>
          </RowSection>
        </fieldset>
      ) : null}
    </li>
  );
}

/** A titled block inside a queue row, so the drawer reads like the edit page it saves you. */
function RowSection({
  title,
  description,
  children,
}: {
  title: string;
  description?: string;
  children: React.ReactNode;
}) {
  return (
    <section className="space-y-3.5 border-t border-line pt-4 first:border-t-0 first:pt-0">
      <div>
        <h3 className="text-[14px] font-semibold tracking-tight">{title}</h3>
        {description ? <p className="mt-0.5 text-[12px] leading-5 text-fg-2">{description}</p> : null}
      </div>
      {children}
    </section>
  );
}
