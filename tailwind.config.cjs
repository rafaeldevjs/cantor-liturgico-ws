module.exports = {
  content: ["./public/**/*.html", "./public/**/*.js"],
  darkMode: "class",
  theme: {
    extend: {
      colors: {
        pergaminho: {
          50: "#FCF9F2",
          100: "#F5EFE2",
          200: "#E8DEC8",
          300: "#D4C3A3",
        },
        liturgia: {
          ouro: "#B58932",
          ouroClaro: "#D9AE54",
          vinho: "#6B1D2F",
          vinhoHover: "#521422",
          oliva: "#3E4E3C",
          tinta: "#261E18",
          tintaSuave: "#5C4F42",
        },
        altar: {
          950: "#0E0D0C",
          900: "#181614",
          800: "#25221E",
          100: "#F2ECE1",
        },
      },
      fontFamily: {
        serif: ['"Cormorant Garamond"', "Georgia", "serif"],
        sans: ['"Plus Jakarta Sans"', "system-ui", "sans-serif"],
      },
    },
  },
  plugins: [],
};
