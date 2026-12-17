import { shallow } from "@collab-poc/sdk";
import { type FormEvent, useState } from "react";
import { useMutation, useSelf, useStorage } from "../collab.ts";

const COLORS = ["#4f46e5", "#0891b2", "#16a34a", "#d97706", "#dc2626"];

export function ProjectCard() {
  // Each selector re-renders this component only when *its* slice changes.
  const name = useStorage((root) => root.project.name);
  const color = useStorage((root) => root.project.color);
  const tags = useStorage((root) => root.project.tags);
  const stars = useStorage((root) => [...root.project.starredBy.keys()], shallow);
  const self = useSelf();
  const canWrite = self?.canWrite ?? false;
  const [tag, setTag] = useState("");

  // A LiveObject field is last-writer-wins per key: two people renaming at once
  // keep one name; one renaming while another recolours keeps both changes.
  const setName = useMutation(({ storage }, value: string) => storage.get("project").set("name", value), []);
  const setColor = useMutation(({ storage }, value: string) => storage.get("project").set("color", value), []);

  const addTag = useMutation(({ storage }, value: string) => {
    const list = storage.get("project").get("tags");
    if (!list.some((t) => t === value)) list.push(value);
  }, []);
  const removeTag = useMutation(({ storage }, index: number) => storage.get("project").get("tags").delete(index), []);

  const toggleStar = useMutation(({ storage, self }) => {
    if (!self) return;
    const starred = storage.get("project").get("starredBy");
    if (starred.has(self.id)) starred.delete(self.id);
    else starred.set(self.id, true);
  }, []);

  if (name === null || color === null || tags === null || stars === null) {
    return <p className="muted">Loading…</p>;
  }

  const onAddTag = (e: FormEvent) => {
    e.preventDefault();
    const value = tag.trim().toLowerCase();
    if (!value) return;
    addTag(value);
    setTag("");
  };

  const starredByMe = self ? stars.includes(self.id) : false;

  return (
    <div className="project" style={{ borderLeftColor: color }}>
      <div className="row">
        <input
          aria-label="Project name"
          value={name}
          onChange={(e) => setName(e.target.value)}
          disabled={!canWrite}
          maxLength={80}
        />
        <button
          className={starredByMe ? "star on" : "star"}
          onClick={() => toggleStar()}
          disabled={!canWrite}
          aria-pressed={starredByMe}
        >
          ★ {stars.length}
        </button>
      </div>

      <div className="row swatches">
        {COLORS.map((c) => (
          <button
            key={c}
            className={c === color ? "swatch on" : "swatch"}
            style={{ background: c }}
            onClick={() => setColor(c)}
            disabled={!canWrite}
            aria-label={`Colour ${c}`}
          />
        ))}
        <span className="muted small">{stars.length ? `Starred by ${stars.join(", ")}` : "No stars yet"}</span>
      </div>

      <div className="row tags">
        {tags.map((t, i) => (
          <span key={`${t}-${i}`} className="tag">
            {t}
            {canWrite && (
              <button className="ghost" onClick={() => removeTag(i)} aria-label={`Remove tag ${t}`}>
                ✕
              </button>
            )}
          </span>
        ))}
        {canWrite && (
          <form onSubmit={onAddTag} className="tag-form">
            <input value={tag} onChange={(e) => setTag(e.target.value)} placeholder="Add tag…" maxLength={24} />
          </form>
        )}
      </div>
    </div>
  );
}
