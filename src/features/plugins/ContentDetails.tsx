import css from './standard.module.css'

type Group = {header?: string[]; rows: string[][]}

// Accept only complete tabular blocks. Ordinary multiline subtitles stay text.
function fields(text: string) {
  const groups: Group[] = []
  let current: Group = {rows: []}
  for (const line of text.split(/\r\n?|\n/u)) {
    const cells = line.split('\t')
    if (cells.length !== 3 || !cells[0].trim() || !cells[1].trim()) return
    if (cells[0].startsWith('# ')) {
      if (!cells[0].slice(2).trim() || (current.header && !current.rows.length)) return
      if (current.rows.length) groups.push(current)
      current = {header: [cells[0].slice(2), cells[1], cells[2]], rows: []}
    } else current.rows.push(cells)
  }
  if (!current.rows.length) return
  return [...groups, current]
}

export function ContentDetails({text}: Readonly<{text: string}>) {
  const groups = fields(text)
  if (!groups) return <div className={css.subtitle}>{text}</div>
  return (
    <>
      {groups.map(({header, rows}, index) => {
        const compact = header && !header[2] && rows.length <= 3 && rows.every(([label, value, note]) => !note && label.length <= 16 && value.length <= 12)
        if (compact) {
          return (
            <section key={index} className={css.fieldGroup}>
              <h4>{header[0]}</h4>
              <dl aria-label={header[1]} className={css.fieldValues}>
                {rows.map(([label, value], i) => (
                  <div key={i}>
                    <dt>{label}</dt>
                    <dd>{value}</dd>
                  </div>
                ))}
              </dl>
            </section>
          )
        }
        const notes = !header || header[2] || rows.some(row => row[2])
        return (
          <div className={css.fieldGroup} key={index}>
            <table className={css.fields}>
              {header && (
                <thead>
                  <tr>
                    <th scope="col">{header[0]}</th>
                    <th scope="col">{header[1]}</th>
                    {notes && <th scope="col">{header[2]}</th>}
                  </tr>
                </thead>
              )}
              <tbody>
                {rows.map(([label, value, note], i) => (
                  <tr key={i}>
                    <th scope="row">{label}</th>
                    <td>{value}</td>
                    {notes && <td>{note}</td>}
                  </tr>
                ))}
              </tbody>
            </table>
          </div>
        )
      })}
    </>
  )
}
