#!/usr/bin/env bash
# Creates the labels, milestones and issues in docs/beta/roadmap.json in a GitHub repository.
# Issues with "state": "done" are then closed with a comment; "open" ones stay open.
# Safe to run again: whatever already exists with the same name or title is not created twice. An
# existing done issue that is still open is closed, unless it already has the script's comment (then
# someone opened it again, and it is left alone).
# A milestone still under its "formerly" name is renamed, not made again. An issue made from an older
# roadmap (no "Responsible" section) gets that section added to its text and is moved to its milestone;
# the rest of what it says is kept.
#
#   tools/create-roadmap.sh [--dry-run] [owner/repo]
#
# Needs gh (signed in) and jq. ROADMAP_PAUSE is the pause in whole seconds after each change
# (0 to 10, default 1). ROADMAP_FILE overrides the input file.
set -euo pipefail

usage() { echo "usage: $0 [--dry-run] [owner/repo]"; }
die() { echo "error: $*" >&2; exit 1; }

dry=0
repo=""
for arg in "$@"; do
  case "$arg" in
    --dry-run) dry=1 ;;
    -h|--help) usage; exit 0 ;;
    -*) usage >&2; die "unknown option $arg" ;;
    *) [[ -z "$repo" ]] || die "more than one repository given"; repo="$arg" ;;
  esac
done
repo="${repo:-AteaHelland/F1Live}"
[[ "$repo" =~ ^[A-Za-z0-9_.-]+/[A-Za-z0-9_.-]+$ ]] || die "repository must be owner/name, got '$repo'"

pause="${ROADMAP_PAUSE:-1}"
[[ "$pause" =~ ^([0-9]|10)$ ]] || die "ROADMAP_PAUSE must be a whole number from 0 to 10"

file="${ROADMAP_FILE:-$(cd "$(dirname "${BASH_SOURCE[0]}")/.." && pwd)/docs/beta/roadmap.json}"
command -v gh >/dev/null || die "gh is not installed"
command -v jq >/dev/null || die "jq is not installed"
[[ -r "$file" ]] || die "cannot read $file"

# Check the whole file before anything is created.
jq -e '
  ([.milestones[].title]) as $m | ([.labels[].name]) as $l |
  ([.issues[].title] | length == (unique | length))
  and ($m | length == (unique | length))
  and all(.issues[]; (.title | length > 0) and (.body | test("## Responsible\n"))
    and (.state == "done" or .state == "open")
    and (.milestone as $x | $m | index($x) != null)
    and all(.labels[]; . as $x | $l | index($x) != null))
' "$file" >/dev/null || die "$file is not a valid roadmap"

gh auth status --hostname github.com >/dev/null 2>&1 || die "gh is not signed in; run: gh auth login"

# Reads all pages of a list.
list() { gh api --hostname github.com --paginate "repos/$repo/$1" --jq "$2"; }
# Sends one JSON object and pauses. Prints gh's answer.
send() {
  gh api --hostname github.com --method "$1" "repos/$repo/$2" --input - <<<"$3"
  sleep "$pause"
}
post() { send POST "$1" "$2"; }

done_comment="Done on the beta branch: built, and checked by tests against stand-in data. Checks against live F1, Jolpica and real devices have their own issues."
comment() { post "issues/$1/comments" "$(jq -nc --arg b "$done_comment" '{body: $b}')" >/dev/null; }
close_issue() {
  send PATCH "issues/$1" '{"state":"closed","state_reason":"completed"}' >/dev/null
  comment "$1"
}

labels="$(list 'labels?per_page=100' '.[].name')"
milestones="$(list 'milestones?state=all&per_page=100' '.[] | "\(.number)\t\(.title)"')"
issues="$(list 'issues?state=all&per_page=100' '.[] | select(.pull_request | not) | {number, state, state_reason, comments, title, body, milestone: .milestone.number} | tojson')"

(( dry )) && echo "Dry run: nothing will be changed in $repo."

created=0
skipped=0
closed=0
changed=0

# Labels. GitHub treats label names without regard to case.
count="$(jq '.labels | length' "$file")"
for (( i = 0; i < count; i++ )); do
  body="$(jq -c ".labels[$i]" "$file")"
  name="$(jq -r '.name' <<<"$body")"
  if grep -Fixq -- "$name" <<<"$labels"; then
    echo "skip label: $name"; skipped=$((skipped + 1)); continue
  fi
  if (( dry )); then echo "would create label: $name"
  else post labels "$body" >/dev/null; echo "created label: $name"; fi
  created=$((created + 1))
done

# Milestones, remembering each one's number for the issues.
declare -A number
while IFS=$'\t' read -r n title; do
  if [[ -n "$title" ]]; then number["$title"]="$n"; fi
done <<<"$milestones"

count="$(jq '.milestones | length' "$file")"
for (( i = 0; i < count; i++ )); do
  body="$(jq -c ".milestones[$i]" "$file")"
  title="$(jq -r '.title' <<<"$body")"
  if [[ -n "${number[$title]:-}" ]]; then
    echo "skip milestone: $title"; skipped=$((skipped + 1)); continue
  fi
  old="$(jq -r '.formerly // ""' <<<"$body")"
  body="$(jq -c 'del(.formerly)' <<<"$body")"
  if [[ -n "$old" && -n "${number[$old]:-}" ]]; then
    number["$title"]="${number[$old]}"
    if (( dry )); then echo "would rename milestone: $old -> $title"
    else send PATCH "milestones/${number[$old]}" "$body" >/dev/null; echo "renamed milestone: $old -> $title"; fi
    changed=$((changed + 1)); continue
  fi
  if (( dry )); then
    echo "would create milestone: $title"
    number["$title"]=0
  else
    answer="$(post milestones "$body")"
    n="$(jq -er '.number' <<<"$answer")" || die "no number returned for milestone '$title'"
    number["$title"]="$n"
    echo "created milestone: $title"
  fi
  created=$((created + 1))
done

# The existing issues by title.
declare -A known
while IFS= read -r line; do
  if [[ -n "$line" ]]; then known["$(jq -r '.title' <<<"$line")"]="$line"; fi
done <<<"$issues"

count="$(jq '.issues | length' "$file")"
for (( i = 0; i < count; i++ )); do
  title="$(jq -r ".issues[$i].title" "$file")"
  want="$(jq -r ".issues[$i].state" "$file")"
  if [[ -n "${known[$title]:-}" ]]; then
    echo "skip issue: $title"; skipped=$((skipped + 1))
    old="${known[$title]}"
    read -r n state reason comments <<<"$(jq -r '"\(.number) \(.state) \(.state_reason) \(.comments)"' <<<"$old")"
    if ! jq -e '(.body // "") | test("## Responsible\\s")' <<<"$old" >/dev/null; then
      milestone="$(jq -r ".issues[$i].milestone" "$file")"
      if (( dry )); then echo "would update issue: $title [$milestone]"
      else
        who="$(jq -r ".issues[$i].body | capture(\"(?<s>## Responsible\\n\\n[^\\n]+)\").s" "$file")"
        send PATCH "issues/$n" "$(jq -c --arg w "$who" --argjson m "${number[$milestone]}" \
          '{body: (((.body // "") | sub("\\s+$"; "")) + "\n\n" + $w + "\n"), milestone: $m}' <<<"$old")" >/dev/null
        echo "updated issue: $title [$milestone]"
      fi
      changed=$((changed + 1))
    fi
    [[ "$want" == done ]] || continue
    if [[ "$state" == open ]]; then
      if (( comments > 0 )); then
        said="$(list "issues/$n/comments?per_page=100" '.[].body')"
        if grep -Fxq -- "$done_comment" <<<"$said"; then echo "left open (opened again): $title"; continue; fi
      fi
      if (( dry )); then echo "would close issue: $title"
      else close_issue "$n"; echo "closed issue: $title"; fi
      closed=$((closed + 1))
    elif [[ "$reason" == completed ]] && (( comments == 0 )); then
      # Closed by a run that stopped before its comment.
      if (( dry )); then echo "would comment on issue: $title"
      else comment "$n"; echo "commented on issue: $title"; fi
    fi
    continue
  fi
  milestone="$(jq -r ".issues[$i].milestone" "$file")"
  if (( dry )); then
    echo "would create issue: $title [$milestone]"
    if [[ "$want" == done ]]; then echo "would close issue: $title"; closed=$((closed + 1)); fi
  else
    body="$(jq -c --argjson m "${number[$milestone]}" ".issues[$i] | {title, body, labels, milestone: \$m}" "$file")"
    answer="$(post issues "$body")"
    echo "created issue: $title [$milestone]"
    if [[ "$want" == done ]]; then
      n="$(jq -er '.number' <<<"$answer")" || die "no number returned for issue '$title'"
      close_issue "$n"; echo "closed issue: $title"; closed=$((closed + 1))
    fi
  fi
  created=$((created + 1))
done

if (( dry )); then echo "Would create $created, change $changed, close $closed, skip $skipped."
else echo "Created $created, changed $changed, closed $closed, skipped $skipped."; fi
